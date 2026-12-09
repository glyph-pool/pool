# Pool architecture

Status: auth, rigs and the GPP/1 gateway slice are implemented. This document fixes boundaries and
data flow; provider job projection, the native scorer, ledger and payouts remain later slices.
Module directories without runtime code still carry `.gitkeep` placeholders.

## 1. System context

| Component | Repo | Runtime | Responsibility |
| --- | --- | --- | --- |
| Web | `web` | Cloudflare Worker (SvelteKit); Bun locally | Public pages, dashboard, same-origin `/api/*` proxy |
| Pool API / WS | `pool` | Origin VPS Bun/Hono (current); Cloudflare Worker + DO target | Auth, GPP/1 gateway, share intake, ledger, payouts, admin |
| Mining sessions | `pool` | Durable Object `MiningSession` (target) | One WebSocket session per miner, resume, credit, backpressure |
| Provider feed | `pool` | Durable Object `ProviderFeed` (target) | One SSE/assignment feed per tenant, fan-out, resync |
| Scorer | `scorer` | C++20 shared library loaded with Bun `bun:ffi` | Stateless native scoring (bpp9000), in-process in the pool and in a miner worker; no sidecar |
| Payout signer | `pool` (signer entrypoint) | Separate origin process with its own key | Consumes approved outbox intents, signs, broadcasts, reports results |
| Database | external / `infra` | PostgreSQL 17 via Hyperdrive | Durable users, miners, epochs, shares, ledger, payouts |
| Cache | Cloudflare DO storage / KV; Redis locally | — | Sessions, rate limits, SSE cursors, idempotency leases |
| Edge | Cloudflare | Workers, WAF, Turnstile, R2, Tunnel | TLS, routing, bot protection, artifacts, origin access |
| Object storage | Cloudflare R2 | — | Task artifacts, releases, database backups |
| Mining provider | external | HTTPS + SSE | Sole path to Qubic: identities, assignments, solutions, verdicts, balance |
| Glyph API | external | HTTPS read-only + optional broadcast | Network status, identity data, signed payout broadcast |

Hard boundary: **the pool never talks to a Qubic node.** It has no node URL, no node client, and no
node credentials. Everything that touches the chain goes through the provider API. Read-only
network data comes from Glyph API. See [PROVIDER.md](PROVIDER.md) and [GLYPH.md](GLYPH.md).

## 2. Trust and authority

1. The provider owns on-chain mining identity and solution submission. It is the authoritative
   source for assignments, phase transitions, solution verdicts and balances. Payout execution is
   a separate, signer-isolated path; the pool API never signs or submits directly.
2. The pool re-scores every share locally with the scorer before submitting it. This is an
   anti-abuse and accounting check, not a replacement for the provider.
3. A share receives a credit only after the provider verdict is `accepted`. Local scorer output can
   reject a share early; it can never create credit on its own.
4. The ledger is append-only double-entry. Balances are derived, never edited in place.
5. Mining lifecycle submission is provider-only. Payout signing is isolated from the API process
   and from the database credentials (see [PAYOUTS.md](PAYOUTS.md)).

## 3. HTTP request flow

```mermaid
sequenceDiagram
    participant B as Browser
    participant CF as Cloudflare
    participant W as Web (3000)
    participant A as Pool API (4000)
    participant R as Redis
    participant P as PostgreSQL
    B->>CF: https://pool.glyphq.org
    CF->>W: tunnel + WAF
    W->>A: /v1/public/* (server-side fetch)
    A->>R: cache lookup
    A->>P: query on miss
    A-->>W: JSON
    B->>CF: https://pool.glyphq.org/api/auth/*
    CF->>W: same-origin Worker route
    W->>A: /api/auth/* unchanged (proxy)
    A->>P: user + account
    A->>R: rate limit
    A-->>B: Set-Cookie (HttpOnly, host-only for the web origin)
```

Middleware order in `src/api` (to be implemented):

1. Request ID (`crypto.randomUUID`) and structured pino logger.
2. OpenTelemetry span, route template as span name.
3. Security headers, CORS allowlist, body size limit.
4. Redis-backed auth rate limit keyed by IP and, for sign-in, IP + username.
5. Auth resolution: better-auth session cookie. GPP miners use opaque rig tokens, not this path.
6. Zod request parsing at the boundary; handlers receive typed values.
7. Response serialization; every error becomes RFC 9457 `application/problem+json`.

Public read endpoints are cacheable at the edge. Authenticated endpoints are `no-store`. See
[API.md](API.md).

## 4. WebSocket and mining flow

Miners connect to `wss://api.pool.glyphq.org/gpp/v1` with one MessagePack envelope per binary frame.
The wire contract lives in the `protocol` repo (GPP/1); `src/protocol` implements a strict profile
walker plus canonical MessagePack codec, and its tests decode every published conformance fixture.
`src/mining/gateway.ts` owns the session state machine and `src/mining/artifacts.ts` owns the task
artifact endpoint and route registration. See [PROTOCOL.md](PROTOCOL.md).

```mermaid
sequenceDiagram
    participant M as Miner
    participant A as Pool API
    participant R as Redis
    participant P as Provider
    participant S as Scorer
    participant D as PostgreSQL
    M->>A: WS upgrade + hello (rig token, version, caps)
    A->>D: authenticateRigToken(token) -> rigId + userId
    A-->>M: welcome (version, limits, rigId, userId, resume token)
    A->>P: JobSource.snapshotFor({rigId, userId})
    P-->>A: epoch phase, job, ANN, difficulty
    A->>D: persist immutable job snapshot
    A-->>M: epoch + job + difficulty
    M->>A: share.submit (client share id, nonce, solution)
    A->>S: ShareScorer.scoreShare(job, nonce, solution)
    alt scorer unavailable (default until FFI lands)
        A-->>M: SCORER_UNAVAILABLE (no row written)
    else error count above pool threshold
        A->>D: share + final pool rejection
        A-->>M: verdict (rejected, final, no credit)
    else accepted
        A->>D: share + provisional pool verdict
        A-->>M: verdict (accepted, pool, final=false) when two-stage granted
        Note over A,P: provider submission and provider-final verdict are injected later
    end
```

Key properties:

- **Session continuity.** The miner remains connected across job changes. A reconnect uses the
  single-use resume token; the server replays recent Postgres verdicts and the current
  `epoch`/`job`/`difficulty`. Invalid or expired tokens produce `RESUME_UNKNOWN` and a fresh hello.
  Session and resume-token state is in-process for the current single-instance runtime; durable
  job/share/verdict/artifact rows are in Postgres.
- **Idempotency.** Every share carries a client-generated idempotency key. Postgres enforces
  `(user_id, client_share_id)` uniqueness and `(job_id, solution_hash)` uniqueness. A
  retransmission returns the stored verdict with `duplicate: true`; a different `shareId` for the
  same full solution is a stale `SHARE_DUPLICATE` verdict, while the uint64 `share.nonce` is only a
  search-index hint. The provider dedup id will reuse the same UUID when submission lands, and the
  provider receives the full 32-byte solution as its nonce.
- **Backpressure.** The server advertises `maxInflightShares` in `welcome`; the gateway rejects an
  excess share with retryable `BACKPRESSURE` without closing the session. `credit` snapshots are
  computed from stored verdicts; provisional pool acceptance is not published as
  `pendingScore` because the score is an error count and provider credit is a separate mapping.
- **Task artifacts.** ANN is transported as raw bytes in the job message. Larger task data is
  content-addressed and served out of band by `GET /v1/tasks/:sha256`; the endpoint verifies the
  stored bytes against the address and length on every read and never serves a mismatched row.
  R2/CDN delivery can replace the storage backend without changing the job descriptor.
- **Hashrate reports** are telemetry for dashboards and rig alerts. They never affect credit.

## 5. Share and credit lifecycle

```mermaid
stateDiagram-v2
    [*] --> scoring
    scoring --> scorer_rejected
    scoring --> submitted
    submitted --> accepted
    submitted --> rejected
    submitted --> submit_failed
    submit_failed --> submitted: retry with same dedup id
    accepted --> score_credited
    rejected --> void
    scorer_rejected --> void
    score_credited --> [*]
    void --> [*]
```

- Durability first: a locally accepted share is committed before any provider call. A provider
  outage never loses accepted work. If the scorer is unavailable, no row is written and the miner
  retries with the same `shareId`.
- `submit_failed` rows are retried by the worker with exponential backoff. The provider's
  `solution/{dedupId}` lookup resolves ambiguous outcomes; a duplicate submission returns the same
  verdict.
- Epoch close freezes shares at the boundary defined by the provider epoch. Late provider verdicts
  become ledger adjustments in the next open epoch, never retroactive edits.

## 6. Ledger and payout flow

1. Accepted verdict → final score credit (a weight in the PPLNS window). This is accounting points,
   not currency; the epoch revenue is not known until close.
2. Epoch close → recognize provider-confirmed revenue in the ledger, compute PPLNS weights from
   accepted share credits, post the balanced distribution transaction to
   `miner:<id>:payable` and the pool fee, and create a draft payout.
3. Approval → signer service signs a canonical payout batch and returns a receipt; the API records
   the receipt hash and transaction IDs.
4. Reconciliation → provider balance and verdict totals must match the ledger movement for the
   epoch. Any variance blocks settlement and pages on-call.
5. Published proof → per-epoch Merkle root of ledger entries and signed payout receipt hash are
   published for miners to verify.

Details and formulas: [PAYOUTS.md](PAYOUTS.md).

## 7. Docker topology

```mermaid
flowchart LR
    Miner[Miner / TUI] -->|WSS| CF[Cloudflare edge]
    Browser[Browser] -->|HTTPS| CF
    CF -->|Tunnel| Caddy[Caddy]
    Caddy -->|pool.glyphq.org| Web[web:3000]
    Caddy -->|api.pool.glyphq.org| API[pool api:4000]
    Worker[pool worker] --> PG[(PostgreSQL 17)]
    API --> PG
    API --> Redis[(Redis)]
    Worker --> Redis
    Note over API,Worker: scorer is an in-process bun:ffi library
    API -->|HTTPS + SSE| Provider[(mining provider)]
    Worker -->|HTTPS + SSE| Provider
    API -->|read-only| Glyph[(Glyph API)]
    Worker --> R2[(Cloudflare R2)]
    Worker -->|signed requests| Signer[payout signer / KMS]
```

- `api` and `worker` use the same image with different commands. Only `api` publishes 4000.
- Postgres and Redis stay on the private Docker network; only Caddy is reachable from the tunnel.
  The scorer is a shared library loaded by the API/worker process, not a network service.
- The signer is not part of the pool image. It has its own network policy, KMS permissions and no
  database credentials.
- Containers run as the non-root `bun` user, with health checks and read-only root filesystems where
  the runtime permits it.

## 8. Failure modes

| Failure | Detection | Behaviour |
| --- | --- | --- |
| Provider 5xx / timeout | circuit breaker, error rate alert | Reads serve last known assignment with `provider_degraded`; submissions queue durably and retry; no credit without verdict |
| Provider SSE disconnect | heartbeat timeout | Reconnect with `Last-Event-ID`; on 400/410 or cursor gap, full context resync |
| Provider assignment stale | age > 2 poll intervals | Flag miners, stop issuing new jobs; do not invent work |
| Scorer unavailable | readiness probe, injected scorer errors | No share row is written; the miner gets a retryable `SCORER_UNAVAILABLE`; no unscored submission, no credit |
| Redis unavailable | readiness probe | Auth fails closed (503); public reads fall back to DB; WS resume disabled |
| PostgreSQL unavailable | readiness probe, pool errors | API returns 503; WS stops accepting shares; never buffer credits in memory |
| Duplicate share frame | unique constraint | Return stored verdict; no second provider submission |
| Epoch boundary race | advisory lock on epoch close | Single closer; shares map to the job epoch that issued them |
| Late verdict after close | provider reconciliation | Adjustment entry in next epoch; audit event |
| Clock skew | NTP monitoring, provider timestamps | Epoch decisions use provider timestamps and stored job snapshots, not wall-clock guesswork |
| Signer unavailable | payout job errors | Payout stays `approved`; no unsigned/handcrafted fallback |

## 9. Module ownership

| Directory | Owns |
| --- | --- |
| `src/api` | Hono app, route groups, middleware, WS upgrade and frame dispatch |
| `src/auth` | better-auth instance, session/bearer resolution, roles, Turnstile |
| `src/config` | Zod-validated environment and constants |
| `src/db` | Drizzle client and schema definitions |
| `src/glyph` | Read-only Glyph API client and cache |
| `src/ledger` | Double-entry postings, balances, epoch ledger roots |
| `src/mining` | GPP/1 session gateway, durable job/share/verdict store, task artifact endpoint |
| `src/observability` | pino, OpenTelemetry, Prometheus metrics, health |
| `src/payouts` | PPLNS calculation, payout batches, reconciliation, receipts |
| `src/protocol` | GPP/1 envelope validation and MessagePack codecs |
| `src/provider` | Provider HTTP/SSE client, retries, ETag cache, dedup |
| `src/scoring` | Scorer HTTP client and result mapping |
| `src/jobs` | Leader-elected background loops and their schedules |

Dependency direction is one-way: `api` and `jobs` are entry points; they call domain modules; domain
modules call `db`, `provider`, `scoring`, `glyph` and `ledger`. Domain modules never import `api`.
