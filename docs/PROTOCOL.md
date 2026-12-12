# GPP/1 in the pool

Status: implemented through the gateway, provider job source and provider submission worker. The
codec lives in `src/protocol`, the session gateway and persistence in `src/mining`, the HTTP
artifact surface in `src/mining/artifacts.ts`, and job projection/submission in `src/jobs`. The
provider job source and scorer are injected boundaries (`JobSource`, `ShareScorer`); when either is
not configured or ready, the pool serves no jobs and returns a typed retryable error instead of
credit.

## 1. Source of truth

The canonical protocol is the separate [`protocol`](https://github.com/glyph-pool/protocol) repository:

| Document | Contents |
| --- | --- |
| `spec/00-overview.md` | Goals, actors, trust boundaries, provider/pool split |
| `spec/01-transport.md` | WSS, binary frames, MessagePack profile, limits, close codes |
| `spec/02-handshake.md` | `hello`/`welcome`, rig-token auth, version/capability negotiation, resume |
| `spec/03-messages.md` | Envelope and message registry |
| `spec/04-jobs-shares.md` | Jobs, tasks, shares, dedup, verdicts, credit |
| `spec/05-errors.md` | Error and close codes, retry semantics |
| `spec/06-security.md` | Tokens, replay, validation, redaction |
| `spec/07-versioning.md` | Semver, compatibility, deprecation |
| `spec/08-conformance.md` | Mandatory fixtures and self-test |

There is **no npm package** and **no `package.json`** in the protocol repo. The pool does not depend
on a shared protocol package or any shared protocol library. It implements the contract from the
documents and validates its codec against the repository's `protocol/fixtures` vectors in the test
suite (the fixtures are read from the sibling `protocol` checkout, never copied or edited).

## 2. Transport mapping

| Spec rule | Pool implementation |
| --- | --- |
| Endpoint `wss://api.pool.glyphq.org/gpp/v1` | `createMiningGateway(...).handleUpgrade` upgrades `/gpp/v1`; `/v1/ws` is an alias |
| Binary frames only, one envelope per frame | Reject text with close `1003`; decode exactly one MessagePack map |
| 256 KiB absolute frame cap | Enforced on every received frame before decode; Bun reassembles fragmented WebSocket messages |
| MessagePack profile | Strict profile walker (no floats, ext, duplicate keys, numeric map keys, depth/collection overflows, trailing bytes) before `msgpackr` decodes |
| Canonical encoding | Canonical writer sorts keys bytewise, uses shortest widths, and emits `bin` for bytes; fixture bytes round-trip exactly |
| ANN as `bin` | Raw bytes in `job.parent.ann`; hashes in `job.task`; never hex |
| Task artifacts out of band | `job.task` descriptor with HTTPS URL, SHA-256 and size; the pool serves verified content-addressed bytes from `GET /v1/tasks/:sha256` |
| TLS only | Caddy/Tunnel terminates TLS; cleartext only on loopback development |
| No compression | `permessage-deflate` disabled |
| Subprotocol `gpp.v1` | Selected when offered; browsers with a foreign `Origin` are rejected with 403 before upgrade |
| Heartbeat 15 s / 45 s | Control ping plus application `ping`/`pong`, negotiated in `welcome` |
| Durable share queue | `welcome.limits.maxInflightShares` bounds the miner's window; accepted shares are verified asynchronously from a Postgres queue |

## 3. Sessions and handshake

```mermaid
sequenceDiagram
    participant M as Miner
    participant W as Pool WS
    participant A as auth
    participant P as provider
    M->>W: upgrade /gpp/v1 (subprotocol gpp.v1)
    M->>W: hello { protocolVersion, client, capabilities, auth.rigToken, resume? }
    W->>A: authenticateRigToken(token)
    A-->>W: { rigId, userId }
    W->>P: JobSource.snapshotFor({ rigId, userId })
    P-->>W: epoch, job, ANN, difficulty
    W-->>M: welcome { sessionId, negotiated version, caps, limits, resumeToken }
    W-->>M: epoch, job, difficulty
    M->>W: share { shareId, jobId, nonce hint, 32-byte solution }
    W-->>M: verdict stage=pool provisional (optional capability)
    W->>P: submit full 32-byte solution as provider nonce (shareId dedup id)
    P-->>W: final verdict
    W-->>M: verdict stage=provider final
```

- `hello` is always the first frame and contains `auth.rigToken`, a user-created rig credential.
  There is no better-auth session, cookie, bearer-header, or username/password fallback on GPP/1.
  The credential is never in the URL or an HTTP header for GPP/1, and it is never logged.
- The pool closes with `AUTH_REQUIRED` (4000) if `hello` does not arrive within 10 s, and with the
  matching error/close code for invalid or revoked tokens.
- The pool sends `welcome` before any other message, then `epoch`, `job` (if active) and
  `difficulty`. The runtime adds `welcome.rigId` and `welcome.userId` as runtime-only
  identification fields; they are outside the canonical `welcome.schema.json` and fixtures, so a
  strict fixture-based validator only sees them on live traffic. Miners ignore unknown `welcome`
  fields.
- A second `hello` on the same connection is a protocol violation (4004); renegotiation requires a
  reconnect.
- Session auth is the rig token validated at handshake; revocation takes effect on the next
  handshake, and there is no in-session credential expiry. A pool-imposed session lifetime closes
  with `AUTH_EXPIRED` (4002).

Pool-side session state is in-process for the current single-instance runtime: user/rig binding,
negotiated capabilities, current job, in-flight share IDs, liveness timestamps, and resume tokens
(single-use, five-minute TTL). Postgres holds the durable job, share, verdict, and artifact rows
that survive reconnect and restart. Shared Redis/DO session state remains a deployment target.

## 4. Message registry mapping

| Message | Direction | Pool module | Action |
| --- | --- | --- | --- |
| `hello` | miner → pool | `protocol` validate, `rigs` verify | Resolve rig token, parse semver/capabilities/resume |
| `welcome` | pool → miner | `mining` | Create session, grant capabilities, issue resume token and limits |
| `epoch` | pool → miner | `mining` | Project provider phase; snapshot on change |
| `job` | pool → miner | `provider` → `mining` | Build from provider assignment/context; ANN bytes; task descriptor |
| `job_cancel` | pool → miner | `mining` | Invalidate a superseded job; shares for it are rejected |
| `difficulty` | pool → miner | `mining` | New threshold applies to subsequent jobs only |
| `share` | miner → pool | `mining` → `scoring` → `provider` | Validate, dedupe, re-score, persist, submit |
| `verdict` | pool → miner | `mining` | Two-stage: optional provisional pool verdict, final provider verdict |
| `hashrate` | miner → pool | `mining` | Telemetry only; update workers; never credit |
| `credit` | pool → miner | `ledger` | Outstanding-window and settled-credit counters |
| `stats` | pool → miner | `mining` | Granted, but periodic provider aggregate snapshots are not emitted until the provider slice lands |
| `ping` / `pong` | both | `api` | Application RTT; nonce echo |
| `error` | both | `api` | Typed code, retryable, retryAfterMs |
| `close` | both | `api` | Application close paired with WS close frame |

Messages for capabilities that were not granted are rejected or ignored exactly as the spec says;
unknown message types produce a typed error, never a silent drop.

## 5. Capabilities

| Capability | Pool grants when | Pool behaviour |
| --- | --- | --- |
| `gpp/resume-1` | Always granted when requested | Sends `resumeToken`, accepts `hello.resume`, replays recent verdicts from Postgres |
| `gpp/two-stage-verdict-1` | Always granted when requested | Sends provisional `stage: "pool"` verdict after local scoring; the provider-stage final verdict lands with provider submission |
| `gpp/hashrate-1` | Always granted when requested | Accepts `hashrate` telemetry; never affects credit |
| `gpp/credit-1` | Always granted when requested | Sends a `credit` snapshot derived from stored verdicts after a share is decided |
| `gpp/stats-1` | Always granted when requested | No periodic `stats` producer yet; granting the capability is not a promise of traffic |

Capabilities are additive. A new capability is enabled server-side and negotiated; old miners keep
working without it. The pool never grants a capability mid-session.

## 6. Shares, scoring and verdicts

1. Decode and validate the `share` payload against the schema; enforce size, nonce-hint range,
   job ownership, deadline, inflight limit and the `(jobId, sha256(solution))` uniqueness rule.
2. Check `shareId` idempotency. A decided or pending share returns the stored verdict with
   `duplicate: true`; the same ID with different content is `INVALID_PAYLOAD`; never rescore or
   resubmit.
3. Re-score through the injected `ShareScorer` using the full 32-byte `solution`, `job.seed`
   (identity public key) and the epoch mining seed from the verified `glyph-task-v1` artifact. With
   no scorer wired the default implementation throws `ScorerUnavailableError`; the gateway returns
   retryable `SCORER_UNAVAILABLE` and writes **no** share row, so the miner resends the same
   `shareId`. A negative or malformed scorer result is a final pool-stage rejection
   (`SHARE_INVALID`), never a guessed score.
4. Apply the depth gate before persisting. bpp9000 scores are error counts (lower better) but shift
   wins first: a share clears the stage floor when `shift > 0 || score <= thresholds.pool`, its
   shift must not exceed the provider task `shiftLimit`, and a non-root child must strictly beat its
   parent re-rated on the child's task data. Missing shift or parent-on-task rating fails closed
   with a retryable scorer error and writes no share. A failed floor, over-limit shift, or
   non-improving child is persisted as a final rejection with `SCORE_ABOVE_THRESHOLD`,
   `SHIFT_ABOVE_LIMIT`, or `PARENT_NOT_BEATEN` respectively.
5. Send the provisional `stage: "pool"`, `final: false`, `accepted` verdict only when
   `gpp/two-stage-verdict-1` was granted. Without it no provisional verdict is fabricated.
6. The provider submission worker submits accepted, non-final shares with a durable idempotency
   key and polls the provider until the verdict and on-chain commit resolve. Until a provider
   accept is confirmed on-chain (or reconciled at epoch close), the share stays non-final with no
   `credit`. No final verdict and no credit are invented while the provider is unavailable.

`job` thresholds are immutable for the life of the job. A `difficulty` update applies to the next
job, never retroactively.

`job.seed` carries the 32-byte computor identity public key required by bpp9000
ant root and mutation scoring; it is not a random mining seed. The injected
`ShareScorer` receives the same bytes through `job.seed`, and the provider
assignment is their only source. The epoch mining seed is the provider
`spectrumDigest`, carried inside the verified `glyph-task-v1` artifact rather
than a job field; the scorer is initialized with both values.

For bpp9000, `share.solution` is the full 32-byte Qubic nonce and is passed to
the scorer and provider submission unchanged. `share.nonce` is only the uint64
search-index/dedup hint bounded by `job.nonce`; it is never the provider nonce.
Work is deduplicated by `(jobId, sha256(solution))`, with a database unique
constraint on `(job_id, solution_hash)`. Distinct solutions may share a hint.

## 7. Resume and replay

- `welcome.resumeToken` is opaque, single-use, bound to the rig, user, client identity and session,
  valid for 5 minutes after issue. Tokens live in the gateway process; a restart invalidates them
  and a miner falls back to a fresh hello.
- `hello.resume.token` resumes the same `sessionId`; the pool replies `resumed: true`, a new token,
  and replays recent verdicts from Postgres plus `epoch`/`job`/`difficulty`. GPP/1 v1 has no
  in-band acknowledgement message: replay is bounded by the five-minute window and a 1,000-message
  cap, and pending (`final: false`) shares are always included.
- Replay is at-least-once; miners dedupe by `shareId` + `stage` + `final`.
- Invalid, expired or reused token → `RESUME_UNKNOWN` (4008); the miner discards it and reconnects
  with a fresh `hello` without `resume`. This is not an auth failure.
- A second live connection for the same user closes the older one with `SESSION_REPLACED` (4007).
- Resume does not replay shares; a miner may resend the same `shareId` and receive the stored
  verdict.

## 8. Backpressure and credit

- The pool advertises `maxInflightShares` in `welcome`; the default is 8. The miner bounds its own
  window with it.
- Accepted shares are written to a durable Postgres queue and verified by a worker pool, so the
  websocket read path never waits for the CPU scorer and a burst is not rejected for volume. The
  pool sends no provisional verdict until the worker records it.
- If the queue is unavailable the share fails closed with retryable `SCORER_UNAVAILABLE`; it is
  never silently accepted.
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
| `SHARE_DUPLICATE` | no | A different `shareId` claims the same `(jobId, sha256(solution))` |
| `SCORE_ABOVE_THRESHOLD` | no | Shift-0 error count above the pool threshold |
| `SHIFT_ABOVE_LIMIT` | no | Child shift exceeds the anchor task-data limit |
| `PARENT_NOT_BEATEN` | no | Non-root child does not beat its parent on the same task data |
| `PARENT_RATING_UNAVAILABLE` / `SHIFT_UNAVAILABLE` | no | Scorer could not prove depth acceptance; no submit |
| `SCORER_UNAVAILABLE` | yes | Scorer down; share was **not** recorded; resend same `shareId` |
| `PROVIDER_DEGRADED` / `PROVIDER_TIMEOUT` | yes | Provider delayed; existing shares stay pending |
| `PROVIDER_UNAVAILABLE` | yes | No new work or verdicts; close 4010 if the session cannot be served |
| `INTERNAL` | yes | Unexpected pool error; no side effect assumed |

## 10. Validation and conformance

- `src/protocol/messages.ts` encodes the release's field constraints with Zod; decoded payloads are
  validated before any domain code sees them.
- MessagePack profile checks (no floats, no extension types, no duplicate keys, string map keys,
  depth/collection bounds, no trailing bytes) run before `msgpackr` decodes the value.
- `src/protocol/codec.test.ts` reads every published fixture from `protocol/fixtures`, asserts the
  JSON projection, re-encodes canonical bytes byte-for-byte, and covers negative vectors
  (duplicate keys, floats, ext, trailing bytes, per-type size cap, wrong major, unknown type).
- The canonical encoder is used for outbound envelopes; the receiver accepts any valid MessagePack
  encoding within the profile, not only canonical bytes.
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
- No browser GPP/1 session; web uses cookie HTTP APIs and rig creation only.
- No provider submission, final verdict, or credit is fabricated when the scorer or provider is
  unavailable; the share stays pending and the miner gets a typed retryable error.
