# Provider integration

Status: scaffold. This is the integration contract for `src/provider`; the client is not
implemented yet. The provider is the pool's **only** path to Qubic. No node RPC, node socket, node
credential or node URL may exist anywhere in this repository.

> Resource paths and field names below are normalized descriptions of the provider's capabilities.
> The provider's published API reference is authoritative for exact paths and payloads; the adapter
> in `src/provider` maps them one-to-one and is the only place that knows them. Do not spread
> provider DTOs into domain modules.

## 1. Configuration

| Variable | Purpose |
| --- | --- |
| `PROVIDER_BASE_URL` | Provider origin, placeholder `https://provider.example` |
| `PROVIDER_API_TOKEN` | Bearer token, injected from the secret store |
| `PROVIDER_TENANT_ID` | Tenant binding when the provider requires an explicit value; otherwise the credential is already tenant-scoped |
| `PROVIDER_REQUEST_TIMEOUT_MS` | Total request timeout, default 10 s |
| `PROVIDER_ASSIGNMENT_POLL_MS` | Assignment poll interval, default 30 000 ms |
| `PROVIDER_SSE_RETRY_MS` | SSE reconnect base delay, default 2 000 ms |

Rules:

- Requests carry `Authorization: Bearer <token>`. Tokens are redacted in logs, traces, error
  bodies and audit metadata.
- Tenant isolation is per credential. The pool never accepts a tenant identifier from a miner.
- Rotate the token by writing the new value to the secret store and restarting the provider client.
  If the provider supports overlap, both tokens are accepted during a bounded window.
- TLS verification is mandatory. Custom CAs are mounted, never disabled.

## 2. Transport policy

| Concern | Policy |
| --- | --- |
| Connect timeout | 3 s |
| Request timeout | `PROVIDER_REQUEST_TIMEOUT_MS`, 10 s default; SSE exempt once streaming |
| Retries in request path | At most 6 attempts, full-jitter exponential backoff 250 ms → 30 s |
| Retries in background | Continue indefinitely with the same backoff and circuit breaker |
| Retryable status | 408, 425, 429, 500, 502, 503, 504, network reset, TLS handshake failure |
| Non-retryable status | Other 4xx; surface a typed error and audit the payload |
| `Retry-After` | Always honoured for 429/503 |
| Circuit breaker | Opens after 5 failures in 30 s; 30 s open; one half-open probe |
| Bulkheads | Assignments 4 concurrent, submissions 16, SSE one connection per ant, metadata 8 |
| Request headers | `Accept`, `Authorization`, `Idempotency-Key` on mutating calls, `If-None-Match` where cached |
| Correlation | `X-Request-Id` forwarded from the inbound share/API request when available |
| Response size | JSON bodies capped at 2 MiB; ANN and task artifacts are raw bytes or signed URLs |
| Clock | Use provider timestamps for epoch/phase decisions; local time only for metrics |

Provider calls never happen inside a database transaction. A transaction closes before the network
call; state transitions are written in short transactions around the result.

## 3. Capability matrix

| Capability | Operation | Method and resource | Cadence / trigger | Cache & consistency | Failure handling |
| --- | --- | --- | --- | --- | --- |
| Service health | `status` | `GET /v1/status` | 30 s health loop | 15 s cache | Degraded flag only; never gates local liveness |
| Tenant status | `tenant` | `GET /v1/tenant` | 30 s, and before epoch close | 15 s cache; ETag | Last known status with `provider_degraded`; no new assignments |
| Identity claim | `computors.claim` | `POST /computors/claim` | Once per miner identity at onboarding or recovery | Idempotent by identity claim key | Retry same key; never claim two identities for one miner |
| Identity stage | `computors.mine` | `GET /computors/mine` | 30 s, and after claim/release | Stage `issued` / `hosted` / `archived` and `live`; store before active | Retry; an `issued` id is not eligible to mine yet |
| Identity release | `computors.release` | `POST /computors/release` | Miner revoke, drain, or failed claim cleanup | Idempotent by computor ID | Retry; release is safe to repeat |
| ID batches | `ids.batches` | `GET /v1/ids/batches`, `GET /v1/ids/batches/{label}` | On miner onboarding and low-water mark | Cursor persisted in DB | Do not hand out unpersisted IDs; retry next poll |
| Pool assignments | `assignments.list` | `GET /v1/pool/assignments` | 30 s leader poll + SSE expedite | ETag/304, snapshot in DB | Serve last snapshot with staleness flag; stop issuing jobs after 2 missed intervals |
| Ant context | `ant.context` | `GET /v1/ant/context` | On new job, phase change, reconnect | ETag/304, 30 s TTL, DB snapshot | Reuse ETag cache; on desync full refetch |
| Ant events | `ant.events` | `GET /v1/ant/events` (SSE) | Persistent stream | `Last-Event-ID` cursor | Reconnect with jitter; full resync on 400/410/gap |
| Ant anchor | `ant.anchor` | `GET /v1/ant/anchor` | Each job and phase transition | 5 s TTL | Use job snapshot anchor; never fabricate |
| Task data | `ant.task-data` | `GET /v1/ant/task-data` | On job build | Content-addressed, immutable | Fetch via signed URL; verify SHA-256 before use |
| ANN roots | `ant.roots` | `GET /v1/ant/roots/{identity}/ann` | Each job build | Immutable per `(epoch, tick)` | Retry; no job without verified root |
| ANN parents | `ant.parents` | `GET /v1/ant/parents/{tick}/{index}/ann` | Each job build | Immutable per key | Retry; reject mismatched depth/hash |
| Tree state | `ant.tree` | `GET /v1/ant/tree/{identity}` | Phase change, hourly reconcile | ETag | Last known tree with staleness flag |
| Tree prediction | `ant.prediction` | `GET /v1/ant/prediction`, `GET /v1/ant/prediction/identities[/{identity}]` | At epoch close, before settlement | Idempotency key per epoch | Retry same key; block payout on mismatch |
| Solution submit | `ant.solutions.submit` | `POST /v1/ant/solutions` | Every locally accepted share | `Idempotency-Key` + dedup ID | Persist locally first; retry same dedup ID |
| Solution lookup | `ant.solutions.lookup` | `POST /v1/ant/solutions/lookup` | Every ambiguous submit or timeout | Strong read after write | Resolve submitted vs not-submitted; never resubmit with a new ID |
| Solution detail | `ant.solutions.get` | `GET /v1/ant/solutions/{dedupId}` | After submit, then 60 s sweep | Authoritative; no stale cache for credit | Pending verdict means hold credit; lookup keeps state |
| Legacy solution | `solution.get` | `GET /solution/{dedupId}` | Compatibility/debug only | Authoritative | Do not use for new credit decisions |
| Balance | `ant.balance` | `GET /v1/ant/balance/{identity}` | 60 s, and immediately before payout approval | 30 s cache; strong read at settlement | Mismatch blocks payout; alert |
| Metrics definitions | `metrics.definitions` | `GET /v1/metrics/definitions`, `PUT /v1/metrics/definitions/{name}/{version}`, `POST /v1/metrics/definitions/{name}/{version}/lifecycle` | Definition registration and review | Immutable versions | Surface errors; never substitute a local definition |
| Metrics runs | `metrics.runs` | `POST /v1/metrics/runs` | Per scoring/verification run | Append-only | Queue and retry; never drop silently |
| Metrics observations | `metrics.observations` | `GET /v1/metrics/observations`, `POST /v1/metrics/observations` | 60 s read; write after run | 60 s cache | Display only; never credit |
| Metrics artifacts | `metrics.artifacts` | `POST /v1/metrics/artifacts` | On artifact publication | Content-addressed | Retry; record hash |
| Attestations | `metrics.attestations` | `POST /v1/metrics/attestations` | On verdict and audit sweep | Immutable | Store raw reference and hash; do not infer credit |
| Rig identity | `rigs.whoami` | `GET /v1/rigs/whoami` | On miner/rig connection | 60 s cache | Show last known; never block mining |
| Rig alerts | `rigs.alerts` | `POST /v1/rigs/alerts` | On threshold breach, deduped | `Idempotency-Key` per alert | Queue and retry; drop after 24 h with audit |
| Rig errors | `rigs.errors` | `GET /v1/rigs/errors` | On dashboard load, 60 s | 60 s cache | Show last known; never block mining on telemetry |

Every capability above is required. A provider capability that is temporarily unavailable degrades
only the features that depend on it; it does not cause the pool to invent data.

## 4. Identity lifecycle

Claim, mine and release are separate state transitions and are recorded in
`provider_identity_claims` with the provider's claim identifier, the miner identity and timestamps.

1. **Claim** — one identity per miner at onboarding. The request is idempotent by miner ID; a repeat
   returns the existing claim.
2. **Mine** — called when the assignment for that identity becomes active. The pool stores the
   provider computor ID before transitioning the miner to `active`.
3. **Release** — on revoke, drain or failed onboarding. Release is retried until the provider
   confirms; local state becomes `released` only then.
4. **Recovery** — on startup the worker lists provider claims and reconciles local rows. Provider
   state wins; mismatches raise an audit event and an alert.

No local miner may submit shares for an identity that is not in `mining` state with a confirmed
claim.

## 5. Assignments and jobs

- The assignment poller is leader-elected with a Redis lock (`SET NX PX`), so exactly one replica
  polls per interval. The lock TTL is shorter than the poll interval and is renewed.
- Requests send `If-None-Match` with the stored ETag. A 304 reuses the cached snapshot and refreshes
  its age; it does not create a new job.
- Assignments are deduplicated by provider assignment ID. An assignment already materialized into a
  job is not reissued.
- SSE phase events may expedite a poll, but the poll remains the fallback and the source of record.
- If the newest assignment is older than two poll intervals, the pool marks the provider degraded,
  stops issuing new jobs and leaves existing jobs to expire naturally. It never synthesizes a job.
- Jobs are persisted with the epoch, ant ID, task ID, parent identity (tick/index/score), ANN length, artifact URL, difficulty, issue and
  expiry timestamps, and the provider assignment ID. The exact job snapshot is retained for audit.

## 6. SSE contract

- One stream per active ant. Request `Accept: text/event-stream`; connect with the stored cursor as
  `Last-Event-ID`.
- Parse `id`, `event`, `data` and `retry` fields. Persist the cursor only after the event has been
  applied transactionally.
- Event types are mapped to domain events: phase change, assignment change, anchor update, verdict
  update, rig alert. Unknown event types are logged and skipped, never applied.
- Reconnect uses full-jitter exponential delay starting at `PROVIDER_SSE_RETRY_MS`, capped at 30 s.
  A successful event resets the delay.
- Force a full context refetch when:
  - the server returns 400, 404 or 410 for the cursor;
  - event IDs move backwards or skip beyond the provider's replay window;
  - the connection has been idle longer than twice the provider heartbeat interval.
- Missed events never stall epoch close: the closer performs a final context and tree read before
  freezing.

## 7. ETag and conditional requests

- Store `etag` with the cached resource body in Redis, keyed by tenant and resource URL, plus a
  database snapshot for resources that must survive Redis loss.
- Send `If-None-Match`; on 304 reuse the body and extend the TTL.
- On 200, replace both the body and the ETag atomically.
- ETags are opaque; never parse them or derive ordering from them.
- Never serve a conditional cache for solutions, verdicts or balances when the value drives credit
  or payout; those reads are always strong.

## 8. Idempotency and deduplication

- Each share gets a UUIDv7 `client_share_id` at intake. The same value is used as the provider
  dedup ID and `Idempotency-Key` for every attempt.
- Database uniqueness: `(miner_id, client_share_id)` on shares, and
  `provider_dedup_id` unique across shares.
- Before retrying an ambiguous submission (timeout, reset, 502), call the canonical
  `solution/{dedupId}` resource (normalized as `solutions.lookup` in the matrix). If the provider
  has the solution, adopt its state; do not resubmit.
- A retry always reuses the original payload hash. A changed payload with the same key is a bug and
  is rejected locally.
- Alerts and admin mutations also carry idempotency keys; see [API.md](API.md).

## 9. Verdicts and reconciliation

Provider verdict is authoritative for credit:

| Provider verdict | Local effect |
| --- | --- |
| `accepted` | `share.accepted`; one final score credit (PPLNS weight); WS verdict to miner; no currency until epoch close |
| `rejected` | `share.rejected`; no credit; reason code stored; WS verdict |
| `orphaned` / `stale` | no credit; audit; counted in epoch statistics |
| pending / unknown | share stays `submitted`; credit held; lookup sweep continues |

Reconciliation loop:

1. Every 60 s, list shares in `submitted` older than the submit timeout.
2. Look each up by dedup ID; adopt the returned verdict.
3. At epoch close, unresolved shares are excluded from the payout window and carried into the next
   epoch's reconciliation queue.
4. Compare provider balance movement, verdict totals and ledger movement. Any non-zero variance
   blocks payout approval and raises a critical alert.

Local scorer disagreement is recorded (`scorer_rejected` vs provider `accepted`, or vice versa) as an
audit event and a metric. It never overrides the provider.

## 10. Error taxonomy

The adapter maps provider responses to typed errors in `src/provider`:

| Type | Trigger | Caller behaviour |
| --- | --- | --- |
| `ProviderUnavailable` | network, 5xx, circuit open | Backoff, queue, degrade |
| `ProviderRateLimited` | 429 | Honour `Retry-After`, reduce concurrency |
| `ProviderAuthError` | 401/403 | Stop calls, alert, rotate credential |
| `ProviderNotFound` | 404 on a resource | Resolve via lookup; audit if unexpected |
| `ProviderConflict` | 409 | Reconcile with lookup before any retry |
| `ProviderValidation` | 422 | Do not retry; audit payload shape |
| `ProviderProtocol` | malformed body, hash mismatch | Fail closed; alert |

API responses never expose provider error bodies or URLs. Miners receive a stable pool error code
(`provider_degraded`, `share_pending`, `internal`) with a retry hint.

## 11. Observability

- Spans: `provider.request` with operation name, status and retry count; never the token or full
  URL query.
- Metrics: request latency by operation, error class, retry count, circuit state, SSE reconnects,
  assignment age, unresolved share count, verdict lag.
- Audit: identity claims/releases, submissions with dedup IDs, verdict adoption, balance mismatches.
- Logs include provider request ID when returned; they never include ANN bodies, solutions or tokens.

## 12. Security boundaries

- Provider credentials live only in the API/worker environment, never in the web tier or miner.
- `src/provider` is the only module allowed to construct provider URLs or read provider DTOs.
- Provider data is untrusted input: validate sizes, hashes and identifiers before persistence.
- Task artifacts are fetched by URL from R2 or a provider-signed URL, with a host allowlist and a
  SHA-256 check. Redirects are not followed to arbitrary hosts.
- The pool does not store provider private keys and does not submit mining transactions directly.
