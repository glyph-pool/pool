> **Correction (2026-12-12):** The v2 design at `designs/pool-engine-v2/design_draft.md` is authoritative for lease scope, parent claims, record tuple, queue admission, and root bootstrap. Where this document conflicts with current code, treat the design plus code as current; the stale statements are being migrated.

# Pool architecture

Status: implemented as one Bun/Hono process through the GPP/1 gateway, provider job projection,
scorer client, ledger and payouts, with a Prometheus `/metrics` endpoint, `GET /openapi.json`, public
stats and a read-only Glyph API client. Durable Objects, R2 artifact delivery and an isolated payout
signer remain targets. `src/observability` (apart from `metrics.ts`) and `src/payouts` are the only
directories without a runtime module; routes live in `src/app.ts`, `src/api` (OpenAPI document and
public projections), `src/rigs`, `src/ledger` and `src/mining`.

## 1. System context

| Component | Repo | Runtime | Responsibility |
| --- | --- | --- | --- |
| Web | `web` | Cloudflare Worker (Next.js via OpenNext); Bun locally | Public pages, dashboard, same-origin `/api/*` proxy |
| Pool API / WS | `pool` | Origin VPS Bun/Hono (current); Cloudflare Worker + DO target | Auth, GPP/1 gateway, share intake, ledger, payouts, admin |
| Mining sessions | `pool` | Durable Object `MiningSession` (target) | One WebSocket session per miner, resume, credit, backpressure |
| Provider feed | `pool` | Durable Object `ProviderFeed` (target) | One SSE/assignment feed per tenant, fan-out, resync |
| Scorer | `scorer` | C++20 engine: shared library for the miner's Bun `bun:ffi` path, internal HTTP service for the pool | Stateless native scoring (bpp9000), ABI v2 parent outputs, AVX2/AVX-512/scalar runtime dispatch; no sidecar |
| Payout signer | external | Outside this service (target: separate origin process with its own key) | Not implemented here; payouts record an operator-supplied external transfer reference |
| Database | external / `infra` | PostgreSQL 17 (direct; Hyperdrive target) | Durable users, rigs, jobs, shares, ledger, payouts |
| Cache | Redis today; Cloudflare DO storage / KV target | Redis | Auth rate limits; session/resume state is in-process today |
| Edge | Cloudflare | Workers, WAF, Turnstile, R2, Tunnel | TLS, routing, bot protection, artifacts, origin access |
| Object storage | Cloudflare R2 (target) | — | Task artifacts, releases, database backups; current artifacts live in Postgres |
| Mining provider | external | HTTPS + SSE | Sole path to Qubic: identities, assignments, solutions, verdicts, balance |
| Glyph API | external | HTTPS read-only | Network status/tick data and identity labels (never submission) |

Hard boundary: **the pool never talks to a Qubic node.** It has no node URL, no node client, and no
node credentials. Everything that touches the chain goes through the provider API. Read-only
network data comes from Glyph API. See [PROVIDER.md](PROVIDER.md) and [GLYPH.md](GLYPH.md).

## 2. Trust and authority

1. The provider owns on-chain mining identity and solution submission. It is the authoritative
   source for assignments, phase transitions, solution verdicts and balances. Payout execution is
   a separate, signer-isolated path; the pool API never signs or submits directly.
2. The pool re-scores every share locally with the scorer before submitting it. This is an
   anti-abuse and accounting check, not a replacement for the provider.
3. A share receives a credit only after the provider verdict is `accepted` and the solution has an
   on-chain commit (or an explicit epoch-close reconciliation). Local scorer output can reject a
   share early; it can never create credit on its own.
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
    W->>A: /v1/public/status (server-side fetch)
    A-->>W: service/version/mining component states
    B->>CF: https://pool.glyphq.org/api/auth/*
    CF->>W: same-origin Worker route
    W->>A: /api/auth/* unchanged (proxy)
    A->>R: auth rate limit
    A->>P: user + session
    A-->>B: Set-Cookie (HttpOnly, host-only for the web origin)
    B->>CF: /v1/me/* and /v1/rigs*
    CF->>W: same-origin proxy
    W->>A: session cookie
    A->>P: typed query
    A-->>W: JSON (no-store)
```

Middleware order as implemented in `src/app.ts`:

1. Request ID from a validated `X-Request-Id` header or UUIDv7; echoed on every response.
2. HTTP metrics middleware records method, matched route template, status and latency.
3. CORS allowlist limited to `WEB_ORIGIN`, with credentials and a 10-minute preflight cache.
4. Redis-backed auth rate limit keyed by IP and, for sign-in, IP + username.
5. Auth resolution: better-auth session cookie. GPP miners use opaque rig tokens, not this path.
6. Zod request parsing at the boundary; handlers receive typed values.
7. Response serialization; every error becomes RFC 9457 `application/problem+json`.

There is no pino, OpenTelemetry, security-header or body-size middleware yet; logs are JSON on
stdout and edge headers are applied by Cloudflare/Caddy. Public responses are `no-store`;
authenticated responses are `no-store`. See [API.md](API.md).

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
    alt scorer service unavailable
        A-->>M: SCORER_UNAVAILABLE (no row written)
    else shift-0 error above the pool threshold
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
  search-index hint. Provider submission uses a deterministic idempotency key derived from the
  immutable submit payload (epoch, identity, parent, anchor, claimed score, and the full 32-byte
  solution as the provider nonce); the provider returns its own dedup reference, which the pool
  stores for receipt lookup. The client `shareId` is not the provider key.
- **Share queue.** The websocket handler validates the envelope, deduplicates by client share id and
  full solution, proves job ownership, and enqueues a compact task on the Postgres-backed durable
  queue; it never scores inline. A bounded worker pool (`SHARE_QUEUE_CONCURRENCY`, default 2)
  reloads the job, re-checks deadline/grace and durable cancellation, scores through the pool
  scorer, applies the same floor/shift gate, records the verdict, and pushes it to the live
  session. A disconnected miner gets the stored verdict on resume replay. `welcome.limits.maxInflightShares`
  remains the miner's advertised window, while the pool absorbs bursts in the durable queue instead
  of rejecting them with `BACKPRESSURE`. `credit` snapshots are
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
    submitted --> accepted_uncommitted: provider accepted
    submitted --> rejected
    submitted --> submit_failed
    submit_failed --> submitted: retry with the same idempotency key
    accepted_uncommitted --> score_credited: onchain commit / epoch-close reconciliation
    accepted_uncommitted --> rejected: retracted before onchain
    accepted_uncommitted --> void: uncommitted timeout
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

1. Provider-final accepted verdict with an on-chain commit (or an explicit epoch-close
   reconciliation) → final score credit (a weight in the PPLNS window). This is accounting points,
   not currency; the epoch revenue is not known until close.
2. A closed epoch's revenue enters only through an imported external settlement statement. The
   ledger recognizes the receivable, then a distribution posts the balanced split to
   `miner:<id>:payable`, the pool fee, and treasury.
3. A miner payout request reserves `payable` into `liability:payout:<id>`; an admin approves it.
   Marking it `paid` requires a real external transfer reference. The pool has no provider transfer
   endpoint and never invents a transaction hash; the signer/KMS that performs the transfer is
   outside this service.
4. Reconciliation → external settlement statement, provider verdict totals, and ledger movement
   must agree for the epoch. Any variance blocks settlement and pages on-call.
5. Published proof (target) → a per-epoch Merkle root of ledger entries and payout receipt hashes
   would let miners verify their allocation. No Merkle/root publication is implemented yet;
   `GET /v1/admin/accounting/integrity` is the current balance check.

Details and formulas: [PAYOUTS.md](PAYOUTS.md).

## 7. Docker topology (local Compose and implementation)

```mermaid
flowchart LR
    Miner[Miner / TUI] -->|WSS /gpp/v1| CF[Cloudflare edge]
    Browser[Browser] -->|HTTPS| CF
    CF -->|Tunnel| Caddy[Caddy]
    Caddy -->|pool.glyphq.org| Web[web:3000]
    Caddy -->|api.pool.glyphq.org| API[pool:4000 Bun/Hono]
    API --> PG[(PostgreSQL 17)]
    API --> Redis[(Redis)]
    API -->|HTTP /v1/score| Scorer[scorer:4100]
    API -->|HTTPS assignment/context polling| Provider[(mining provider)]
    API -.target.-> Glyph[(Glyph API)]
    API -.target.-> R2[(Cloudflare R2)]
```

- The runtime is one Bun/Hono process, `pool:4000`. The GPP/1 gateway, sessions, job projection,
  submission worker, ledger and payouts run in that process; there is no separate worker
  entrypoint. The provider client follows `/v1/ant/events` through one SSE feed per process; a
  phase/anchor event forces the job source to refresh and pushes the new snapshot to live sessions
  immediately. The durable cursor lives in `provider_event_cursors`, so a restart resumes with
  `Last-Event-ID`; when the stream is unavailable the job source keeps polling and the runtime
  reports the feed as degraded. `bun:ffi` is the miner's scorer path, not the pool's: the pool calls
  the scorer over HTTP.
- In local Compose, Postgres and Redis stay on the private Docker network and only Caddy is reachable
  from the optional tunnel. Production has no origin Caddy.
  Task artifacts are content-addressed in Postgres and served by `GET /v1/tasks/:sha256`; R2/CDN
  delivery is a target backend that changes storage, not the job descriptor.
- The payout signer/KMS is not part of the pool image and is outside this service. The pool stores
  requests, approvals and the external transfer reference; it never signs or broadcasts.
- Containers run as the non-root `bun` user, with health checks and read-only root filesystems where
  the runtime permits it.

## 8. Failure modes

| Failure | Detection | Behaviour |
| --- | --- | --- |
| Provider 5xx / timeout | circuit breaker, error rate alert | Reads serve last known assignment with `provider_degraded`; submissions queue durably and retry; no credit without verdict |
| Provider refresh failure | poll error inside `staleGraceMs` | Serve the last valid snapshot for up to 30 s; after that no new jobs; submissions stay in the durable journal |
| Provider state stale | snapshot older than the grace window | Flag miners, stop issuing new jobs; do not invent work |
| Scorer unavailable | readiness probe, injected scorer errors | No share row is written; the miner gets a retryable `SCORER_UNAVAILABLE`; no unscored submission, no credit |
| Redis unavailable | readiness probe | Auth fails closed (503); readiness fails; existing sessions and public status remain |
| PostgreSQL unavailable | readiness probe, pool errors | API returns 503; WS stops accepting shares; never buffer credits in memory |
| Duplicate share frame | unique constraint | Return stored verdict; no second provider submission |
| Epoch boundary race | advisory lock on epoch close | Single closer; shares map to the job epoch that issued them |
| Late verdict after close | provider reconciliation | Adjustment entry in next epoch; audit event |
| Clock skew | NTP monitoring, provider timestamps | Epoch decisions use provider timestamps and stored job snapshots, not wall-clock guesswork |
| Signer unavailable | payout job errors | Payout stays `approved`; no unsigned/handcrafted fallback |

## 9. Module ownership

| Directory | Owns |
| --- | --- |
| `src/app.ts`, `src/server.ts` | Hono app, route groups, middleware, process lifecycle, WS upgrade dispatch |
| `src/runtime` | Mining runtime composition, HTTP/WebSocket dispatch, public/admin status registry |
| `src/auth` | better-auth instance, session-cookie resolution, roles, Turnstile, Redis limits |
| `src/config` | Zod-validated environment and constants |
| `src/db` | Drizzle client and schema definitions |
| `src/ledger` | Double-entry postings, balances, accounting modes, settlements, payouts, audit |
| `src/mining` | GPP/1 session gateway, durable job/share/verdict store, task artifact endpoint |
| `src/observability` | In-process Prometheus registry, `/metrics` rendering and bearer authorization |
| `src/protocol` | GPP/1 envelope validation and MessagePack codecs |
| `src/provider` | Provider HTTP/SSE client, retries, ETag cache, dedup |
| `src/scoring` | Scorer HTTP client and result mapping |
| `src/jobs` | Provider job source, identity leases, submission worker |
| `src/rigs` | Rig credential issuance, rotation, revocation and browser routes |
| `src/api` | OpenAPI 3.1 document, public stats and the optional Glyph network projection |
| `src/glyph` | Read-only Glyph API client: GET allowlist, TTL cache, ETags, circuit breaker, typed errors |
| `src/payouts` | Placeholder; payout logic is in `src/ledger` |

Dependency direction is one-way: `app.ts`/`runtime` and `jobs` are entry points; they call domain
modules; domain modules call `db`, `provider`, `scoring` and `ledger`. Domain modules never import
the Hono app.
