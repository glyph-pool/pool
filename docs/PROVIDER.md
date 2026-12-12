> **Correction (2026-12-12):** The v2 design at `designs/pool-engine-v2/design_draft.md` is authoritative for lease scope, parent claims, record tuple, queue admission, and root bootstrap. Where this document conflicts with current code, treat the design plus code as current; the stale statements are being migrated.

# Provider integration

Status: implemented in `src/provider` as an app-independent client. The composition root supplies
its values; wiring lives outside this module. The provider is the pool's **only** path to Qubic. No node RPC, node socket, node credential or node URL may exist
anywhere in this repository.

> Resource paths and field names below are the provider's published contract. `src/provider` maps
> them one-to-one; it is the only module that constructs provider URLs or reads provider DTOs. The
> client is independent of `src/config`, the HTTP app and the job manager: callers inject its values.

## 1. Configuration

The composition root supplies these values; `src/provider` never reads `process.env`. `src/config.ts`
reads only the first two:

| Variable | Purpose |
| --- | --- |
| `PROVIDER_BASE_URL` | Provider origin, placeholder `https://provider.example` |
| `PROVIDER_API_TOKEN` | Bearer token, injected from the secret store |

`PROVIDER_TENANT_ID`, `PROVIDER_REQUEST_TIMEOUT_MS`, `PROVIDER_ASSIGNMENT_POLL_MS` and
`PROVIDER_SSE_RETRY_MS` appear in `.env.example`/Compose but are **not read** by the current
composition root. It uses the provider client defaults below, and the job source refreshes
snapshots at most every 5 s with a 30 s stale grace. Tenant isolation is per credential.

Client options are explicit and testable:

```ts
import { createProviderClient } from "./provider/index.ts";

const provider = createProviderClient({
  baseUrl: "https://provider.example",
  token: tokenFromSecretStore,
  fetch: globalThis.fetch, // injectable for tests and alternate runtimes
  timeoutMs: 10_000,
  maxAttempts: 6,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 30_000,
  sseRetryMs: 2_000,
  maxJsonBytes: 2 * 1024 * 1024,
  // allowIdentityMutations defaults to false; claim/release are operator actions.
});
```

Rules:

- Every provider request carries `Authorization: Bearer <token>`. Tokens are never logged and are
  redacted from error messages and typed problem details.
- Tenant isolation is per credential. The pool never accepts a tenant identifier from a miner.
- Rotate the token by writing the new value to the secret store and restarting the client. The
  client holds one token for its lifetime.
- TLS verification is mandatory. Custom CAs are mounted, never disabled.

## 2. Module surface

| File | Responsibility |
| --- | --- |
| `client.ts` | `ProviderClient` methods and `createProviderClient` |
| `contracts.ts` | Zod response/input schemas and the domain types inferred from them |
| `transport.ts` | URL construction, bearer auth, timeout, retries, conditional reads, body limits |
| `sse.ts` | `text/event-stream` parser and reconnecting event loop |
| `errors.ts` | Typed errors, RFC 9457 problem parsing, retry classification, redaction |
| `idempotency.ts` | Canonical JSON and deterministic mutation keys |
| `index.ts` | Public exports; nothing outside `src/provider` imports a private module |

Domain types preserve the provider field names exactly (`annHex`, `annBytes`, `shouldMineFor`,
`effectiveBcScore`, `verdictCode`, …). Normalization stops at parsing and validation; the adapter
does not rename, re-case or reinterpret provider fields. Credit, payout and job decisions belong to
the caller.

## 3. Transport policy

| Concern | Policy |
| --- | --- |
| Connect/request timeout | `timeoutMs`, 10 s default, applied through the body read |
| Retry attempts | 6 by default, configurable; the first attempt counts as attempt 1 |
| Backoff | Full-jitter exponential, 250 ms → 30 s by default |
| `Retry-After` | Always honoured for 429 and 503; supports delay-seconds and HTTP-date |
| Retryable status | 408, 425, 429, 500, 502, 503, 504, network reset, TLS handshake failure |
| Non-retryable status | Other 4xx; surface a typed error and audit the payload |
| Conditional reads | `If-None-Match`; 304 returns `{ notModified: true, etag, tick }` |
| Request headers | `Accept`, `Authorization`, `Idempotency-Key` on mutating calls, `If-None-Match` where cached |
| Correlation | `X-Request-Id` forwarded when supplied |
| Response size | JSON bodies capped at `maxJsonBytes` (2 MiB default); error bodies capped at 64 KiB |
| Redirects | Rejected (`redirect: "error"`); credentials never follow a redirect |
| SSE timeout | The request timeout applies until response headers arrive; streaming is then exempt |

The transport retries reads and mutating calls. A submission retry reuses the exact serialized body
and the same `Idempotency-Key`, so the provider's own dedup layer sees one logical submission.

Circuit breakers, bulkheads, leader election, persistence and cross-process deduplication are the
caller's responsibility; they are not hidden inside the client.

## 4. Capability matrix

`Conditional` means the method returns a union with `notModified: true` when the caller's ETag still
matches.

| Capability | Client method | Method and resource | Cache / consistency | Failure handling |
| --- | --- | --- | --- | --- |
| Service health | `status` | `GET /v1/status` | 15 s caller cache | Degraded flag only; never gates local liveness |
| Tenant status | `tenant` | `GET /v1/tenant` | 15 s caller cache | Last known status with `provider_degraded`; no new assignments |
| Identity stage | `computorsMine` | `GET /computors/mine` | Store before active | Retry; an `issued` id is not eligible to mine yet |
| Pool assignments | `assignments` (conditional) | `GET /v1/pool/assignments` | Caller stores ETag and snapshot | Serve last snapshot with a staleness flag |
| Ant context | `context` (conditional) | `GET /v1/ant/context` | Caller stores ETag and snapshot | On desync, full refetch |
| Ant events | `antEvents` | `GET /v1/ant/events` (SSE) | Caller persists `lastEventId` | Reconnect with jitter; clear cursor on 400/404/410 |
| Ant anchor | `anchor` | `GET /v1/ant/anchor?tick=` | Job snapshot; caller TTL | Retry; never fabricate an anchor |
| Task data | `taskData` | `GET /v1/ant/task-data?anchorTick=` | Content-addressed, immutable | Retry; validate `valid`, `shiftLimit` and targets length |
| Root ANN | `rootAnn` | `GET /v1/ant/roots/{identity}/ann` | Immutable per `(epoch, tick)` | Retry; no job without a verified root |
| Parent ANN | `parentAnn` | `GET /v1/ant/parents/{tick}/{index}/ann` | Immutable per key | Retry; reject mismatched depth/hash |
| Tree state | `tree` (conditional) | `GET /v1/ant/tree/{identity}?cursor=` | Caller ETag + cursor | Last known tree with staleness flag |
| Tree prediction | `prediction` | `GET /v1/ant/prediction` | Hourly reconcile | Surface errors; never substitute a local rule |
| Prediction identities | `predictionIdentities`, `predictionIdentity` | `GET /v1/ant/prediction/identities[/{identity}]` | Hourly reconcile | Surface errors; never infer credit |
| ID batches | `idBatches`, `idBatch` | `GET /v1/ids/batches[/{label}]` | Cursor persisted by caller | Do not hand out unpersisted IDs |
| Balance | `balance` | `GET /v1/ant/balance/{identity}` | Strong read at settlement | Mismatch blocks payout; alert |
| Solution submit | `submitSolution` | `POST /v1/ant/solutions` | `Idempotency-Key` + dedup ID | Persist locally first; retry the same key/body |
| Solution lookup | `lookupSolutions` | `POST /v1/ant/solutions/lookup` | Strong read after write | Resolve submitted vs not-submitted; never resubmit with a new ID |
| Solution detail | `getSolution` | `GET /v1/ant/solutions/{dedupId}` | Authoritative; no stale cache for credit | Pending verdict means hold credit |
| Metrics attestations | `postAttestation` | `POST /v1/metrics/attestations` | Immutable | Store reference and hash; retry with the same key |
| Rig identity | `rigWhoami` | `GET /v1/rigs/whoami` | 60 s caller cache | Show last known; never block mining |
| Rig alerts | `rigAlert` | `POST /v1/rigs/alerts` | `Idempotency-Key` per alert | Queue and retry; drop after 24 h with audit |
| Rig errors | `rigErrors` | `GET /v1/rigs/errors?kind=` | 60 s caller cache | Show last known; never block mining on telemetry |
| Identity claim | `claimComputors` | `POST /computors/claim` | Explicit operator action | Requires `allowIdentityMutations: true` |
| Identity release | `releaseComputors` | `POST /computors/release` | Explicit operator action | Requires `allowIdentityMutations: true` |

Every response is validated against a Zod schema. Unknown response fields are ignored so provider
additions do not break the client. Critical invariants are enforced:

- `taskData.valid` requires `targets`, `shiftLimit` and `baseHour`; `targets.length` must equal
  `8760 + shiftLimit` and contain only `0`/`1`.
- `rootAnn.annHex.length` must equal `annBytes * 2`; the same check applies to parent ANNs.
- Anchor responses with `status: "ok"` require `tick` and a 64-hex `digest`.
- Solution receipts and verdicts validate the provider's status/verdict enums and numeric codes as
  opaque provider values; no local enum is invented.
- Assigned identities are 60-character provider identities. Provider nonces are 32 bytes
  (64 hexadecimal characters) and are carried as `share.solution`; `share.nonce` is only the
  GPP/1 uint64 search-index hint and is never submitted as the provider nonce.

## 5. Verified live state

Read-only probe on 2026-12-09, epoch 243. These are observations, not constants; every job takes the
values from the current response.

- Tenant `glyphpool`, float 3,000,000.
- 180 assigned identities, all `live` and `shouldMineFor`; 1 qualified. 180 computors reported
  `hosted`.
- Context: mode `live`, phase `mining`, epoch 243, initial tick 93,210,000, context tick 93,225,925.
- Threshold 4,350; advance threshold 3,504; freshness window 15,000 ticks; max children 0
  (unbounded).
- Latest anchor tick 93,225,924, digest present.
- Task data at that anchor: `valid`, `baseHour` 40,823, `shiftLimit` 6, targets length 8,766
  (8,760 first-frame hours + 6 shift hours), `dataHash` `38d8…ef86`.
- Root ANN: 34,816 bytes, `annHex` 69,632 characters, root record score 4,294,967,295, root record
  shift 0.
- Nonce rules: `algoByte` 1, mode 2..2, L 1..10, K 0..255. The provider's K bound is authoritative;
  the old 1,000/8,928 assumptions must not leak into live jobs.

No solution was submitted and no identity was claimed during the probe. Tests use sanitized
fixtures of these bodies and a local mock server; they never write to the provider.

## 6. SSE contract

`antEvents({ signal, lastEventId, retryMs, onConnect, onPhase, onAnchor, onUnknownEvent, onError, onResync })`:

- Sends `Accept: text/event-stream` and the stored cursor as `Last-Event-ID`.
- Parses `id`, `event`, `data` and `retry` fields, including multi-line data and comment heartbeats.
- On connect the provider emits one `phase` event and the newest `anchor` event, then pushes changes;
  `onConnect` fires once per accepted stream response, before any event.
- `phase` data is validated as the context phase object; `anchor` data is `{epoch, tick, digest}`.
- Handlers are awaited. `lastEventId` advances only after the handler returns, so the caller can
  persist the cursor after applying the event.
- Unknown event names are skipped and passed to `onUnknownEvent`; they are never applied as known
  state.
- Reconnect uses full-jitter exponential delay from `retryMs`, capped at 30 s. A successful event
  resets the delay. The `retry:` field updates the base delay.
- A 400, 404 or 410 for the cursor clears the cursor and invokes `onResync(reason)` before
  reconnecting; the next connection has no `Last-Event-ID`. Authentication failures stop the loop
  with `ProviderAuthError`.
- Aborting the signal ends `antEvents` without throwing; an in-flight stream and its reader are
  cancelled.

The pool process runs one feed (`src/jobs/provider-events.ts`). It writes the cursor to
`provider_event_cursors` after subscribers applied an event, clears it on resync, and notifies the
job source and GPP gateway. Subscribers are bounded and awaited in order; a feed failure never stops
the poll path.

Missed events never stall epoch close: the closer performs a final context and tree read before
freezing.

## 7. ETag and 304

- The client does not hide a cache. Callers pass the stored ETag and persist the returned one, keyed
  by tenant and resource URL.
- Conditional results are discriminated unions:

```ts
const result = await provider.context({ etag: storedEtag });
if (result.notModified) {
  // result.etag, result.tick; reuse the cached body
} else {
  // result.data, result.etag, result.tick
}
```

- On 200, replace both the body and the ETag atomically. ETags are opaque; never parse them or
  derive ordering from them.
- `X-Ant-Tick` is parsed on both 200 and 304. It is the provider tick, not a local clock.
- Never serve a conditional cache for solutions, verdicts or balances when the value drives credit
  or payout; those methods do not send `If-None-Match`.

## 8. Idempotency and deduplication

- The submission request carries a deterministic `Idempotency-Key` derived from the immutable submit
  payload (epoch, identity, parent tick/index, anchor tick, claimed score, and the full 32-byte
  solution hex). It is not the GPP/1 `shareId`.

```ts
await provider.submitSolution(solution, { idempotencyKey: submissionKey });
```

- The same key is sent on every attempt, and the serialized body is identical across retries. The
  provider returns its own `dedupId`, which the pool stores as the receipt reference for
  `lookupSolutions`/`getSolution`.
- A changed payload with the same key is a caller bug and must be rejected locally by durable
  uniqueness: `(miner_id, client_share_id)` on shares, and
  `(provider_submissions.solution_hash)` plus `(provider_submissions.idempotency_key)` on the
  submission journal.
- Before retrying an ambiguous submission (timeout, reset, 502), call `lookupSolutions` (or
  `getSolution`) with the returned `dedupId`. If the provider has the solution, adopt its state; do
  not resubmit with a new key.
- Alerts, claims, releases and attestations also carry deterministic idempotency keys. Lookups are
  safe to repeat.

## 9. Verdicts and reconciliation

The provider verdict is authoritative for credit:

| Provider verdict/status | Local effect |
| --- | --- |
| `accepted` / `scored` | Provisional until `onchain` exists. While `onchain` is null the share stays non-final in `accepted_uncommitted` with no credit. Once committed it becomes `share.accepted` with one deterministic weight credit; no currency until epoch close. |
| `rejected` | `share.rejected`; no credit; reason code stored |
| `expired` / retracted (`publish_failed`, `parent_gone`, `publish_rejected`) | No credit; audit; re-mine only under the provider's retry rules |
| `pending` / `queued` | Share stays `submitted`; credit held; lookup sweep continues |

Recovery uses the returned `dedupId` and `onchain` block. A pending verdict means hold credit; a
lookup keeps state. A retraction before onchain (`expired`, `publish_failed`, `parent_gone`,
`publish_rejected`) becomes a final rejection/stale with no credit. An accepted solution that never
commits within the configured reconciliation window is finalized `stale`/`PROVIDER_UNCOMMITTED` and
never silently rewritten if it commits later; that is an operator adjustment, not a verdict edit.
Local scorer disagreement is an audit event and metric, never an override.

## 10. Error taxonomy

| Type | Trigger | Caller behaviour |
| --- | --- | --- |
| `ProviderUnavailable` | network, timeout, 408/425/5xx, retry exhausted | Backoff, queue, degrade |
| `ProviderRateLimited` | 429 | Honour `Retry-After`, reduce concurrency |
| `ProviderAuthError` | 401/403 | Stop calls, alert, rotate credential |
| `ProviderNotFound` | 404 | Resolve via lookup; audit if unexpected |
| `ProviderConflict` | 409 (for example a stale epoch) | Re-read context; reconcile with lookup before any retry |
| `ProviderValidation` | 400/422 and other non-retryable 4xx | Do not retry; audit payload shape |
| `ProviderProtocol` | malformed JSON, schema failure, size limit | Fail closed; alert |
| `ProviderOperationNotAllowed` | claim/release without the operator flag | Reject locally; no network call |
| `ProviderConfigurationError` | empty token, invalid origin, invalid limits | Fail startup |

Errors expose `code`, `status`, `problem`, `retryAfterMs` and `requestId`. The RFC 9457 problem body
is parsed only after schema validation; the credential is redacted from every string before it is
attached. API responses never expose provider error bodies or URLs. Miners receive a stable pool
error code (`provider_degraded`, `share_pending`, `internal`) with a retry hint.

## 11. Observability

- Spans: `provider.request` with operation name, status and retry count; never the token or a full
  query string.
- Metrics: request latency by operation, error class, retry count, circuit state, SSE reconnects,
  assignment age, unresolved share count, verdict lag.
- Audit: identity claims/releases, submissions with dedup IDs, verdict adoption, balance mismatches.
- Logs include the provider request ID when returned; they never include ANN bodies, solutions or
  tokens. The client itself does not log request headers or bodies.

## 12. Security boundaries

- Provider credentials live only in the API/worker environment, never in the web tier or miner.
- `src/provider` is the only module allowed to construct provider URLs or read provider DTOs.
- Provider data is untrusted input: validate sizes, hashes and identifiers before persistence.
- Responses are capped at 2 MiB; redirects are rejected; the bearer token never crosses origins.
- Task artifacts, if referenced by the provider, are fetched by the caller from an allowlisted host
  with a SHA-256 check. The client does not follow arbitrary artifact URLs.
- The pool does not store provider private keys and does not submit mining transactions directly.

## 13. Tests

Provider tests are self-contained and write only to a local mock HTTP server:

- Bearer header and query construction.
- Zod validation of the live context, assignments, computor, anchor, task-data and root ANN
  fixtures.
- 304 + ETag round trip and `X-Ant-Tick`.
- Retry with `Retry-After`, full-jitter backoff, attempt exhaustion, no retry on auth/malformed
  bodies, request timeout.
- Typed error mapping, RFC 9457 parsing and token redaction.
- Task-data `anchorTick` query and the 8,766-character target frame.
- Root ANN length check (34,816 bytes / 69,632 hex characters).
- Submission payload equality and dedup-id idempotency across retries; lookup/get receipts.
- SSE parser across chunk boundaries, event IDs, `Last-Event-ID` reconnect, 410 cursor reset,
  unknown events and abort.
- Claim/release disabled by default and enabled only by the operator flag.

Run `bun run typecheck`, `bun run check` and `bun run test` from the repository root.
