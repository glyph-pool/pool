# GPP/1 in the pool

Status: scaffold. The pool's GPP/1 implementation will live in `src/protocol` (codec and validation),
`src/api` (WebSocket termination) and `src/mining` (session and share state). Nothing is
implemented yet.

## 1. Source of truth

The canonical protocol is the separate [`protocol`](https://github.com/glyph-pool/protocol) repository:

| Document | Contents |
| --- | --- |
| `spec/00-overview.md` | Goals, actors, trust boundaries, provider/pool split |
| `spec/01-transport.md` | WSS, binary frames, MessagePack profile, limits, close codes |
| `spec/02-handshake.md` | `hello`/`welcome`, bearer auth, version/capability negotiation, resume |
| `spec/03-messages.md` | Envelope and message registry |
| `spec/04-jobs-shares.md` | Jobs, tasks, shares, dedup, verdicts, credit |
| `spec/05-errors.md` | Error and close codes, retry semantics |
| `spec/06-security.md` | Tokens, replay, validation, redaction |
| `spec/07-versioning.md` | Semver, compatibility, deprecation |
| `spec/08-conformance.md` | Mandatory fixtures and self-test |

There is **no npm package** and **no `package.json`** in the protocol repo. The pool does not depend
on a shared protocol package or any shared protocol library. It implements the contract from the
documents and validates against the JSON Schema and conformance fixtures, vendored into
`src/protocol/` (or regenerated at build time) with the spec version recorded.

## 2. Transport mapping

| Spec rule | Pool implementation |
| --- | --- |
| Endpoint `wss://api.pool.glyphq.org/gpp/v1` | Hono route upgrades `/gpp/v1` on port 4000; `/v1/ws` is an alias for the same GPP/1 upgrade |
| Binary frames only, one envelope per frame | Reject text with close `1003`; decode exactly one MessagePack map |
| 256 KiB absolute frame cap | Enforced while accumulating fragments, before allocation |
| MessagePack profile | `msgpackr` with extension types disabled, floats rejected, duplicate keys rejected |
| ANN as `bin` | Raw bytes in `job.parent.ann`; hashes in `job.task`; never hex |
| Task artifacts out of band | `job.task` descriptor with HTTPS URL, SHA-256 and size; bytes from R2 |
| TLS only | Caddy/Tunnel terminates TLS; cleartext only on loopback development |
| No compression | `permessage-deflate` disabled |
| Subprotocol `gpp.v1` | Selected when offered |
| Heartbeat 15 s / 45 s | Control ping plus application `ping`/`pong`, negotiated in `welcome` |
| Max 8 inflight shares | `welcome.limits.maxInflightShares`; excess rejected with `BACKPRESSURE` |

## 3. Sessions and handshake

```mermaid
sequenceDiagram
    participant M as Miner
    participant W as Pool WS
    participant A as auth
    participant P as provider
    M->>W: upgrade /gpp/v1 (subprotocol gpp.v1)
    M->>W: hello { protocolVersion, client, capabilities, auth.bearer, resume? }
    W->>A: validate bearer, load miner
    A-->>W: session user + miner
    W->>P: assignment/context (cached or fresh)
    P-->>W: epoch, job, ANN, difficulty
    W-->>M: welcome { sessionId, negotiated version, caps, limits, resumeToken }
    W-->>M: epoch, job, difficulty
    M->>W: share { shareId, jobId, nonce, solution }
    W-->>M: verdict stage=pool provisional (optional capability)
    W->>P: submit solution with shareId as dedup id
    P-->>W: final verdict
    W-->>M: verdict stage=provider final
```

- `hello` is always the first frame and contains `auth.bearer`; there is no separate auth frame.
  The token is never in the URL or an HTTP header for GPP/1.
- The pool closes with `AUTH_REQUIRED` (4000) if `hello` does not arrive within 10 s, and with the
  matching error/close code for invalid or expired tokens.
- The pool sends `welcome` before any other message, then `epoch`, `job` (if active) and
  `difficulty`.
- A second `hello` on the same connection is a protocol violation (4004); renegotiation requires a
  reconnect.
- Session auth is rechecked against better-auth expiry during the connection; expiry closes with
  `AUTH_EXPIRED` (4002).

Pool-side session state in Redis (`gpp:sess:<sessionId>`) holds the user/miner binding, negotiated
capabilities, last server sequence, inflight share IDs and resume token hash. Postgres holds share
state; Redis state is reconstructible.

## 4. Message registry mapping

| Message | Direction | Pool module | Action |
| --- | --- | --- | --- |
| `hello` | miner → pool | `protocol` validate, `auth` verify | Resolve bearer, parse semver/capabilities/resume |
| `welcome` | pool → miner | `mining` | Create session, grant capabilities, issue resume token and limits |
| `epoch` | pool → miner | `mining` | Project provider phase; snapshot on change |
| `job` | pool → miner | `provider` → `mining` | Build from provider assignment/context; ANN bytes; task descriptor |
| `job_cancel` | pool → miner | `mining` | Invalidate a superseded job; shares for it are rejected |
| `difficulty` | pool → miner | `mining` | New threshold applies to subsequent jobs only |
| `share` | miner → pool | `mining` → `scoring` → `provider` | Validate, dedupe, re-score, persist, submit |
| `verdict` | pool → miner | `mining` | Two-stage: optional provisional pool verdict, final provider verdict |
| `hashrate` | miner → pool | `mining` | Telemetry only; update workers; never credit |
| `credit` | pool → miner | `ledger` | Outstanding-window and settled-credit counters |
| `stats` | pool → miner | `mining` | Session/pool aggregate counters |
| `ping` / `pong` | both | `api` | Application RTT; nonce echo |
| `error` | both | `api` | Typed code, retryable, retryAfterMs |
| `close` | both | `api` | Application close paired with WS close frame |

Messages for capabilities that were not granted are rejected or ignored exactly as the spec says;
unknown message types produce a typed error, never a silent drop.

## 5. Capabilities

| Capability | Pool grants when | Pool behaviour |
| --- | --- | --- |
| `gpp/resume-1` | Always at launch | Sends `resumeToken`, accepts `hello.resume`, replays unacked verdicts |
| `gpp/two-stage-verdict-1` | Always at launch | Sends provisional `stage: "pool"` verdict after local scoring, then final provider verdict |
| `gpp/hashrate-1` | Always at launch | Accepts `hashrate`, updates worker telemetry |
| `gpp/credit-1` | Always at launch | Sends `credit` counters |
| `gpp/stats-1` | Always at launch | Sends `stats` on a bounded cadence |

Capabilities are additive. A new capability is enabled server-side and negotiated; old miners keep
working without it. The pool never grants a capability mid-session.

## 6. Shares, scoring and verdicts

1. Decode and validate the `share` payload against the schema; enforce size, nonce range, job
   ownership, deadline, inflight limit and the `(jobId, nonce)` uniqueness rule.
2. Check `shareId` idempotency. A decided or pending share returns the stored verdict with
   `duplicate: true`; the same ID with different content is `INVALID_PAYLOAD`; never rescore or
   resubmit.
3. Re-score with the scorer HTTP service. If the scorer is unavailable, return a retryable
   `SCORER_UNAVAILABLE` and write no share row; the miner resends the same `shareId`.
4. Persist the share with its solution bytes, score and dedup IDs. A scorer rejection is persisted
   as a final pool-stage verdict with no provider submission.
5. Send the optional provisional `stage: "pool"` accepted verdict when the capability is granted.
6. Submit to the provider with `shareId` as the dedup id. Persist the submit attempt and any
   response before replying.
7. Map the provider verdict to the final `verdict` message; insert the score credit only for
   `accepted`. If the provider is slow, hold final credit; if it is unavailable, the share stays
   `submitted` and the reconciliation sweep resolves it by dedup ID later.

`job` thresholds are immutable for the life of the job. A `difficulty` update applies to the next
job, never retroactively.

## 7. Resume and replay

- `welcome.resumeToken` is opaque, single-use, bound to the user, client identity and session, valid
  for 5 minutes after disconnect.
- `hello.resume.token` resumes the same `sessionId`; the pool replies `resumed: true`, a new token,
  and replays unacknowledged verdicts plus `epoch`/`job`/`difficulty`.
- Replay is at-least-once; miners dedupe by `shareId` + `stage` + `final`.
- Invalid, expired or reused token → `RESUME_UNKNOWN` (4008); the miner discards it and reconnects
  with a fresh `hello` without `resume`. This is not an auth failure.
- A second live connection for the same user closes the older one with `SESSION_REPLACED` (4007).
- Resume does not replay shares; a miner may resend the same `shareId` and receive the stored
  verdict.

## 8. Backpressure and credit

- The pool advertises `maxInflightShares` in `welcome`; the default is 8.
- Exceeding the window, share rate or temporary capacity rejects the individual share with
  `BACKPRESSURE` (retryable, with `retryAfterMs`); it does not close the session.
- Repeated abuse escalates to `RATE_LIMITED` then close 4005.
- `credit` reports settled and pending credit so miners can display earnings; it is not a promise of
  on-chain balance.
- During provider degradation the pool stops issuing new jobs, keeps sessions alive where possible,
  and never invents anchors, tasks or verdicts.

## 9. Errors and close codes

The pool uses only the registry in `spec/05-errors.md` and `spec/01-transport.md`:

| Code | Meaning |
| --- | --- |
| 1000, 1001 | Normal, going away |
| 1003, 1009 | Unsupported data, message too big |
| 1013 | Try again later |
| 4000 | `AUTH_REQUIRED` |
| 4001 | `AUTH_INVALID` / `AUTH_FORBIDDEN` |
| 4002 | `AUTH_EXPIRED` |
| 4003 | `VERSION_UNSUPPORTED` |
| 4004 | `PROTOCOL_VIOLATION` |
| 4005 | `RATE_LIMITED` |
| 4006 | `HEARTBEAT_TIMEOUT` |
| 4007 | `SESSION_REPLACED` |
| 4008 | `RESUME_UNKNOWN` |
| 4009 | `SERVER_DRAINING` |
| 4010 | `PROVIDER_UNAVAILABLE` |
| 4011 | `SERVER_OVERLOADED` |
| 4012 | `SESSION_EXPIRED` |

Typed `error` payloads carry `code`, `message`, `retryable` and optional `retryAfterMs`,
`details` and `shareId`. Miners branch on `code`, never on message text. Pool error mapping to
provider states is defined in [PROVIDER.md](PROVIDER.md).

### 9.1 Message error codes

| Code | Retryable | Meaning |
| --- | --- | --- |
| `AUTH_REQUIRED` / `AUTH_INVALID` / `AUTH_EXPIRED` | no | Close 4000/4001/4002 |
| `AUTH_FORBIDDEN` | no | Valid token without pool access; close 4001 |
| `VERSION_UNSUPPORTED` | no | Major/version mismatch; close 4003 |
| `CAPABILITY_UNSUPPORTED` | no | Message belongs to an ungranted capability |
| `PROTOCOL_VIOLATION` | no | Malformed frame/envelope; close 4004 |
| `INVALID_PAYLOAD` | no | Schema rejection; a share is not recorded |
| `BACKPRESSURE` | yes | Inflight/queue limit; retry after a delay |
| `RATE_LIMITED` | yes | Session rate limit; close 4005 on abuse |
| `JOB_UNKNOWN` / `JOB_STALE` / `JOB_EXPIRED` / `JOB_CANCELLED` | no | Job is not usable |
| `DEADLINE_PASSED` / `NONCE_OUT_OF_RANGE` / `SHARE_INVALID` / `ANCHOR_MISMATCH` | no | Share cannot earn credit |
| `SHARE_DUPLICATE` | no | A different `shareId` claims the same `(jobId, nonce)` |
| `SCORE_BELOW_THRESHOLD` | no | Local pool threshold not met |
| `SCORER_UNAVAILABLE` | yes | Scorer down; share was **not** recorded; resend same `shareId` |
| `PROVIDER_DEGRADED` / `PROVIDER_TIMEOUT` | yes | Provider delayed; existing shares stay pending |
| `PROVIDER_UNAVAILABLE` | yes | No new work or verdicts; close 4010 if the session cannot be served |
| `INTERNAL` | yes | Unexpected pool error; no side effect assumed |

## 10. Validation and conformance

- Schemas are JSON Schema 2020-12, vendored under `src/protocol/schemas/` with the spec version in
  a manifest. The pool validates decoded envelopes against the schema before touching domain code.
- MessagePack profile checks (no floats, no extension types, no duplicate keys, depth/collection
  bounds) run before schema validation.
- The mandatory fixtures from the protocol repo are copied into `src/protocol/fixtures/` and run by
  `bun test`. A CI job may additionally check the vendored copy against the upstream protocol repo
  and fail on drift.
- Canonical encoding is used for fixtures and logs; the receiver accepts any valid MessagePack
  encoding within the profile.
- The pool records the negotiated GPP/1 version and capability set on every session for support.

## 11. Versioning

- Envelope `v` is `1`; the pool rejects other majors with 4003.
- Negotiated version is `1.<min(server.minor, client.minor)>.0`; prerelease versions are rejected as
  stable.
- Additive fields and capabilities are backward compatible; removals and semantic changes require
  GPP/2 at `/gpp/v2`.
- The pool supports the current major for at least 90 days after a successor is published and
  announces deprecation through `welcome` stats/logs, not by silently changing semantics.

## 12. What the pool does not do

- No Qubic node access, no stratum port, no JSON-RPC dialect.
- No protocol npm package and no runtime import from the `protocol` repo.
- No task bytes inlined per job beyond the ANN bytes the spec places in `job.parent.ann`.
- No credit based on hashrate reports, self-reported scores or unverified shares.
- No browser GPP/1 session; web uses cookie HTTP APIs only.
