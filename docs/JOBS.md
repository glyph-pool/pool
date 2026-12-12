> **Current (2026-12-12):** the simplified pipeline in `designs/pool-simplification/design_draft.md` is authoritative. The v2 design is archived history; the ported engine is removed.

# Provider job manager

Status: implemented in `src/jobs`. Depends on the provider client, the GPP/1
gateway, the mining store, and the native scorer boundary. This document is the
operational contract for the provider-backed job path; it is not a deployment
guide.

## 1. Overview

The provider is the only Qubic path. The job manager turns provider tree state
into GPP/1 depth-aware jobs, leases a provider identity to each rig, persists the
mapping, and submits accepted shares to the provider exactly once.

```text
provider context/assignments/anchor
        │
        ▼
ProviderJobSource ──► glyph-task-v1 artifact (TaskArtifactStore)
        │                    │
        ├── identity lease ──┤
        ├── tree/parent ANN  │
        ▼                    ▼
   miningStore.saveJob   GET /v1/tasks/:sha256
        │
        ▼
   GPP/1 gateway ──► miner ──► share (solution = full 32-byte nonce)
        │
        ▼
ProviderSubmissionWorker ──► POST /v1/ant/solutions (idempotent)
        │
        ▼
 provider verdict + onchain ──► final share verdict + credit
```

Runtime API (`src/jobs/index.ts`):

- `createProviderJobSource(options)` — inject into the GPP gateway as the
  `JobSource`.
- `createProviderRuntime(options)` / `startProviderRuntime(options)` — build the
  instrumented provider client, job source, submission worker and SSE feed from
  explicit values. The caller owns configuration, shutdown and HTTP wiring.
  `events` is the feed (null when disabled); its phase/anchor events call
  `ProviderJobSource.requestRefresh()` and let the gateway push sessions.

The Bun entrypoint (`src/server.ts` → `src/runtime`) is that caller. It:

1. verifies Postgres and the committed migration journal before serving;
2. builds `createProviderRuntime` with `PostgresTaskArtifactStore`, the
   Postgres lease store, `miningStore`, the cached scorer `/readyz` gate, and
   `MINING_UNCOMMITTED_TIMEOUT_MS`;
3. builds `createMiningGateway` with the provider job source,
   `createHttpShareScorer({ baseUrl: SCORER_URL, artifacts })`, rig-token auth,
   and `WEB_ORIGIN`/`BETTER_AUTH_URL` as the only browser origins;
4. mounts `registerMiningRoutes(app)` for `/v1/tasks/:sha256`, `/gpp/v1`, and
   `/v1/ws`, then upgrades WebSocket requests in `Bun.serve.fetch` before Hono;
5. stops the SSE feed and submission worker and closes GPP sessions on SIGTERM/SIGINT.

Runtime activation requires `PROVIDER_BASE_URL`, `PROVIDER_API_TOKEN`,
`SCORER_URL`, and `PUBLIC_API_BASE_URL`. If any is missing the HTTP API and GPP
session surface remain up, no job is issued, and `/v1/public/status` reports
`mining.mode: "degraded"` with the missing component states. Even when all four
are set, job issuance still fails closed until the scorer's `GET /readyz`
reports ready. `/v1/admin/overview` exposes the same state plus machine-readable
reasons (never URLs or tokens).

No node is contacted and no score or credit is invented locally.

## 2. Provider reads and validation

`snapshotFor({ userId, rigId })` refreshes at most once per
`refreshIntervalMs` (default 5 s) and shares a single in-flight refresh. A
provider SSE phase/anchor event calls `requestRefresh()`, so the next snapshot
bypasses that interval; an in-flight refresh keeps the flag for the next call.
A failed refresh may serve the last valid snapshot for `staleGraceMs`
(default 30 s):

- `GET /v1/ant/context`
- `GET /v1/pool/assignments`
- `GET /v1/ant/anchor`

Required consistency before anything is issued:

- context `mode` is `live`;
- context, assignments and anchor report the same epoch;
- context `threshold` and `advanceThreshold` are positive;
- `spectrumDigest`, `topologyHash` and `dataHash` are 64-hex;
- nonce rules are not inverted (`kMin <= kMax`);
- the epoch fingerprint (`spectrumDigest`, `topologyHash`, `dataHash`) is stable
  for the whole epoch; a mid-epoch change fails the refresh.

When the phase is `mining` and the anchor is `ok`, the source also reads
`GET /v1/ant/task-data?anchorTick=...` and requires `valid`, matching
epoch/anchor, `baseHour`, `shiftLimit` and `targets.length == 8760 + shiftLimit`
with only `0`/`1` characters. A provider error or invalid payload fails closed:
no job is issued. A cached valid snapshot may be served for `staleGraceMs` while
a refresh fails, but never past the job deadline.

If the phase is not `mining`, the anchor is not `ok`, no eligible identity is
available, or the scorer is not ready, the snapshot still carries the epoch and
difficulty but `job` is `null`.

## 3. Task artifact: `glyph-task-v1`

Artifacts are canonical UTF-8 JSON with this fixed key order:

```json
{
  "version": "glyph-task-v1",
  "epoch": 243,
  "anchorTick": 93225924,
  "shiftLimit": 6,
  "baseHour": 40823,
  "targets": "<8760 + shiftLimit binary trits>",
  "spectrumDigest": "<64 hex>",
  "topologyHash": "<64 hex>",
  "dataHash": "<64 hex>"
}
```

- `targets` is the full provider string, never truncated or re-encoded.
- `spectrumDigest` is the epoch mining/random-pool seed for the native scorer.
- `topologyHash` / `dataHash` are the provider contexts hashes.
- No timestamp or pool-local value is part of the bytes, so the same provider
  task data always has the same SHA-256.

The bytes are stored through `TaskArtifactStore` and served at
`GET /v1/tasks/:sha256`. The job descriptor carries that SHA-256 (32 raw bytes),
the exact byte size, and `artifactUrl = <publicApiBaseUrl>/v1/tasks/<sha256>`.
The URL base is configuration, never a provider/vendor host. A miner must verify
the SHA-256 and size before scoring; the pool verifies the same values before
issuing the job.

## 4. Parent selection and depth

For the leased identity the source reads `GET /v1/ant/tree/{identity}` page by
page (at most `parentPolicy.maxTreePages`, 64 nodes per page) and rejects the
tree unless its identity and epoch match the leased identity and the tree tick
is at least the anchor tick.

A stored node is eligible only when all of these hold:

- `selfTick` is in the current epoch (`>= initialTick`) and not after the anchor;
- `shift <= taskData.shiftLimit` and `shift <= 168`;
- `anchorTick <= selfTick <= anchor`;
- `1 <= depth < parentPolicy.maxDepth` (the pool's own depth cap);
- effective children `< breadth cap`, where effective children is
  `max(provider childCount, jobs this pool issued from that parent)` and the cap
  is `min(pool maxParentChildren, provider maxChildrenPerParent)` when the
  provider cap is non-zero.

Eligible nodes are partitioned by headroom (`shift < shiftLimit`). Headroom
candidates are considered first because only they can advance the frame; within
each class the consensus ranking applies: **higher shift, then lower error**,
with depth only as a diversity tie-break. The first
`parentPolicy.maxParentAttempts` candidates have their ANN fetched from
`GET /v1/ant/parents/{tick}/{index}/ann`; the response must be `ok`, report the
same `parentTick`/`parentIndex`/`epoch`, and decode to exactly 34,816 bytes. A
mismatched or unavailable ANN is skipped, never repaired.

The virtual root is used **only** when the identity tree is empty (bootstrap):

- `parent.tick = 0`
- `parent.index = 4294967295` (uint32 max, the only root sentinel)
- `parent.score = 4294967295`
- `parent.shift = 0`
- `parent.ann` = the identity's provider root ANN, exactly 34,816 bytes

When the tree is non-empty but no node is safe, **no job is issued**. Re-rooting
would discard inherited shift and consume the shared epoch node budget. A malformed
tree, parent ANN, or a tree from another identity/epoch fails closed.

A job is stable for its TTL. Provider anchor ticks advance while the rig is
walking; the source keeps serving the same job id and deadline until the TTL
expires, then issues work for the current anchor. Rotating on every anchor
would reset the deadline every refresh and discard the walk in progress. The
pool also spaces new jobs per identity (`parentPolicy.identityJobIntervalMs`,
default the provider refresh interval) and records every used parent in
`provider_parent_states`. This is the pool's own breadth/depth throttle; the
provider's protocol child cap is currently 0 (unbounded).

Every job carries:

- `parent.shift` from the selected node (0 for the root), including the GPP/1
  wire payload; a legacy payload without the field decodes as 0;
- `task` = the verified `glyph-task-v1` descriptor above (its `shiftLimit` is
  also persisted with the job mapping for local re-validation);
- `nonce.min = context.nonceRules.kMin`, `nonce.max = context.nonceRules.kMax`
  (epoch 243: `0..255`); this is the pool search-index range, not the provider
  nonce;
- `algorithm = { id: "bpp9000", version: <configured scorer build> }`.

Two different 32-byte values are intentionally kept apart:

| Field | Meaning |
| --- | --- |
| `job.seed` | Decoded provider assignment `publicKey` (32 bytes). This is the computor identity public key used by bpp9000 ant scoring. It is not random and not the epoch seed. |
| artifact `spectrumDigest` | The epoch mining/random-pool seed, returned as `JobSnapshot.epochMiningSeed` and loaded by both pool and miner scorer contexts. |

The root ANN response must match the leased assignment identity and the current
epoch. That is the only public-key binding the provider exposes: the assignment
supplies `identity` + `publicKey` together, and the root ANN is requested for
that identity.

`issuedAt = now` and `deadline = now + jobTtlMs`. Qubic epochs close
Wednesday 12:00 UTC; `EpochState.startsAt` / `endsAt` are derived from that
fixed weekly schedule for operator progress. They are not provider-supplied
wall-clock values. The provider phase still decides whether work is served.

## 5. Identity leases

`provider_identity_leases` maps `(identity, epoch)` to one rig. The primary key
is the concurrency guarantee: a second rig cannot acquire an unexpired lease.
The owning rig refreshes the lease on each snapshot; an abandoned lease expires
after `leaseTtlMs` and can be taken over.

Eligible seeds are `live && shouldMineFor` with a valid 32-byte `publicKey`,
ordered by `qualified`, then `effectiveBcScore` (higher is better), then
`priority` (ascending) and identity. Every lane starts at the head of that
queue; the lease store serializes acquisition, so the best IDs stay leased and
later rigs queue rather than sharing an identity.
Fewer identities than lanes therefore produce deterministic queueing, not
double assignment.

Each GPU is one lane and one lease. A GPU rig runs one miner process per GPU
with no lane argument; each process claims a free GPU locally, the gateway
assigns the lowest free lane for the rig, and the provider lease key includes
that lane. CPU rigs have one lane and one lease.

## 6. Lifecycle

1. **Refresh** provider state and validate the epoch fingerprint.
2. **Retire** managed jobs whose epoch is older, whose anchor tick is behind the
   current anchor, whose deadline has passed, or whose phase left `mining`.
   Cancellation touches only jobs recorded in `provider_job_identities`.
3. **Lease** one eligible identity to the requesting rig for the epoch.
4. **Fetch/cache** the identity root ANN and the task artifact for
   `(epoch, anchorTick, hashes)`.
5. **Select** the parent from the identity tree (or the root only for an empty
   tree), persist the job with `miningStore.saveJob`, and persist
   `provider_job_identities`
   (`jobId -> identity/epoch/rig/user/anchor/threshold/parent/shift limit`).
   A re-issued job for the same identity/anchor retires the previous one.
6. **Serve** `epoch`, `difficulty`, `job`, and `epochMiningSeed` as the GPP
   snapshot. Jobs are cached by `(epoch, anchorTick, identity)` while their
   deadline is live.
7. **Accept** shares through the gateway. The pool scorer re-scores with the
   same job inputs and the epoch mining seed, including `parent.shift` and the
   task `shiftLimit`; the depth gate is applied before recording.
8. **Gate and submit** accepted, non-final shares once. A candidate must
   strictly beat the identity record before the provider call (see §8).
9. **Finalize** the share only from a provider verdict; an on-chain receipt
   advances the identity record.

`saveJob` is idempotent for identical content and fails if a job ID is re-issued
with different content. A new epoch or anchor always produces a new job ID.

## 7. Score, shift, and local acceptance

bpp9000 score is an **error count**. Lower is better, but shift wins first.

- Stage floor: `shift > 0 || score <= thresholds.pool`. The context threshold is
  4350 at epoch 243; a shifted child may legitimately have a higher error.
- Anchor bound: `shift <= taskData.shiftLimit` (6 at epoch 243) and `<= 168`.
- Depth bound: a non-root child must strictly beat its parent **re-rated on the
  child's task data** — higher shift, then lower error. The recorded
  `parent.score` is never sufficient, and the scorer's parent shift must match
  `job.parent.shift`.
- Root children are exempt from the improvement rule but still obey the floor
  and shift bound.
- `job.thresholds.pool` carries the provider error-count threshold;
  `job.thresholds.network` carries `advanceThreshold`; `difficulty` exposes both.

The gateway and the submission worker both apply this gate. If the scorer
cannot supply the child shift or the parent-on-task rating, the pool fails
closed: the share is not submitted and no credit is written. A failed floor is
`SCORE_ABOVE_THRESHOLD`; an over-limit shift is `SHIFT_ABOVE_LIMIT`; a
non-improving child is `PARENT_NOT_BEATEN`. None receive credit.

### Record gate

Qubic ranks an identity by its single best network. The pool therefore applies
a second, stricter gate before the provider call:

- `identity_records` stores the current `(shift, error, tick, index)` for each
  identity/epoch;
- when no record exists, the best observed `provider_parent_states` row stands
  in (highest shift, then lowest error);
- a candidate must strictly beat that tuple: higher shift, or equal shift and
  lower error;
- a non-record candidate is finalized `NOT_A_RECORD` with no provider call and
  no deposit risk;
- only an accepted provider verdict with an on-chain receipt advances
  `identity_records` and appends one `identity_record_events` row.

The old `provider_submissions` array is not the record authority.

## 8. Provider submission and exactly-once rules

`provider_submissions` is the durable journal. A row is inserted before the
network call and survives restarts.

- **Nonce**: provider `nonce` is `hex(share.solution)`, the full 32-byte Qubic
  nonce (64 hex characters). GPP/1 `share.nonce` is only the uint64
  search-index/dedup hint and is never sent to the provider or truncated into
  the nonce.
- **Dedup**: by SHA-256 of the solution. `provider_submissions.solution_hash` is
  unique in addition to the gateway's `(jobId, solution_hash)` share dedup. A
  second share with the same solution receives a final `stale` verdict with
  `SHARE_DUPLICATE`/`duplicate: false` and no credit.
- **Idempotency**: the key is derived deterministically from the immutable
  submit payload (`epoch`, `identity`, `parent`, `anchor`, `claimedScore`,
  `nonce`) and stored on the row. Every retry after a network failure or process
  restart reuses it, so the provider can collapse duplicates.
- **Claim**: a row is claimed under a lock (`lockedUntil`) and a due time
  (`nextAttemptAt`). Another worker cannot process it concurrently.
- **Provider 5xx/429**: retry with `Retry-After` or exponential backoff capped at
  `maxBackoffMs`. The share stays non-final and no credit is written.
- **Provider 409**: final `stale` / `PROVIDER_STALE`, no credit; the job is not
  retried in the same epoch.
- **Provider validation/not-found**: final `rejected` / `PROVIDER_REJECTED`, no
  credit.
- **Auth/configuration/protocol failure**: submission state `failed`; the share
  remains non-final and uncredited. This is a degraded state for operators, not
  a share rejection.
- **Provider `pending`**: state `awaiting_verdict`; later polls resolve by
  `dedupId` lookup and never resubmit.
- **Accepted**: provider acceptance is provisional until the solution has an
  on-chain commit. The share stays non-final with submission state
  `accepted_uncommitted`; the worker polls `lookupSolutions(dedupId)` until the
  receipt has `onchain`, then writes a final accepted verdict with the dedup
  reference, the provider-computed score/shift when present (otherwise the
  verified local score/shift), and a deterministic weight credit.
  A retraction (`rejected`, `expired`, `parent_gone`, `publish_failed`) before
  onchain becomes a final rejection/stale with no credit.
- **Uncommitted timeout**: if no onchain commit appears within
  `uncommittedTimeoutMs` (default 1 hour), the share is finalized `stale` with
  `PROVIDER_UNCOMMITTED` and no credit. A later commit is an operator
  reconciliation, never a silent rewrite.
- **Final history**: `#writeFinalVerdict` never overwrites a final share. A
  late conflicting provider outcome is reported through `onError` and recorded
  on the submission journal as `final_conflict` for out-of-band reconciliation.
- **Credit weight**: `w = max(8760 - min(error, 8760), 1) * (shift + 1)`, a
  positive integer that increases with shift and decreases with error. The raw
  error count is never used directly as credit.
- **Rejected/duplicate/expired**: final with no credit.

The worker selects shares that are non-final and whose pool-stage verdict is
`accepted` (`shares.status` is `pending` until the provider decides). A missing
job→identity mapping or missing verified score blocks the submission with a
`blocked` journal row instead of guessing.

Finalization is transactional: the provider-stage verdict row, `shares.final`,
`shares.status` and the submission journal state move together. A provider
verdict is never overwritten.

## 9. Failure states

| Condition | Behaviour |
| --- | --- |
| Provider context/assignments/anchor down | Fail closed after `staleGraceMs`; no new jobs; existing jobs remain until deadline. |
| Epoch/anchor changes | Managed stale jobs are cancelled; new job IDs are issued; no stale-epoch reuse. |
| Epoch fingerprint changes mid-epoch | Refresh fails; no job is served. |
| Task data invalid / wrong length | No job; artifact is never built. |
| Root ANN missing, wrong identity/epoch, wrong length | No job. |
| No eligible/live assignment, or all leased | Snapshot has the epoch but no job (queued). |
| Scorer not ready (`scorerReady`) | Snapshot has the epoch but no job. |
| Shift-0 score above provider maximum | Final `rejected` / `SCORE_ABOVE_THRESHOLD`, no provider call, no credit. |
| Shift above anchor limit | Final `rejected` / `SHIFT_ABOVE_LIMIT`, no provider call. |
| Non-improving child | Final `rejected` / `PARENT_NOT_BEATEN`, no provider call; the 1M QU deposit is never risked on an unproven child. |
| Parent-on-task rating or shift missing | Submission blocked; never guessed or replaced by `parent.score`. |
| Tree empty | Root bootstrap job. |
| Tree non-empty but no safe parent | No job; never re-root. |
| Tree/parent ANN wrong identity/epoch/length | Fail closed; no job. |
| Accepted but not onchain | `accepted_uncommitted`, no credit, lookup sweep until commit/retraction/timeout. |
| Unknown submit outcome | Same idempotency key retried; never a new submission key. |
| Duplicate solution | One provider submission; later duplicates final with no credit. |

## 10. Persistence

| Table | Purpose |
| --- | --- |
| `jobs`, `shares`, `verdicts`, `task_artifacts` | Shared mining/GPP persistence owned by the mining slice. |
| `provider_identity_leases` | Durable epoch-scoped identity leases. |
| `provider_job_identities` | Durable `jobId -> provider identity`, parent `(tick,index,shift,depth,ANN hash)`, and task shift limit. |
| `provider_parent_states` | Observed parent state and this pool's issued-child count, for breadth throttling. |
| `provider_submissions` | Durable submission journal, idempotency key, solution hash, verdict, onchain reconciliation state and backoff. |
| `identity_records`, `identity_record_events` | Current record per identity/epoch and append-only record history. |
| `share_queue` | Postgres share queue claimed with `FOR UPDATE SKIP LOCKED`; Redis remains for auth only. |

Artifacts are content-addressed and reverified on read. Provider tokens are not
persisted by this module.

## 11. Tests

`test/jobs` runs against a mock HTTP provider serving the recorded epoch-243
fixtures and a local Postgres. Coverage includes root and depth job
construction, headroom preference, over-limit/full/wrong-ANN parents, stale
anchor and wrong-tree rejection, artifact hash/size verification, epoch/anchor
staleness, identity leases and queueing, duplicate solutions,
accepted/rejected/duplicate verdicts, 5xx backoff with restart idempotency, 409
staleness, frame-0 rejection, shifted acceptance above the error threshold,
accepted-without-onchain hold, retraction before onchain, and the migration's
schema contract. No test submits to the live provider.
