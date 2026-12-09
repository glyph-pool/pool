# Provider job manager

Status: implemented in `src/jobs`. Depends on the provider client, the GPP/1
gateway, the mining store, and the native scorer boundary. This document is the
operational contract for the provider-backed job path; it is not a deployment
guide.

## 1. Overview

The provider is the only Qubic path. The job manager turns provider state into
GPP/1 root jobs, leases a provider identity to each rig, persists the mapping,
and submits accepted shares to the provider exactly once.

```text
provider context/assignments/anchor
        │
        ▼
ProviderJobSource ──► glyph-task-v1 artifact (TaskArtifactStore)
        │                    │
        ├── identity lease ──┤
        ├── root ANN         │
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
 provider verdict ──► final share verdict + credit only when accepted
```

Runtime API (`src/jobs/index.ts`):

- `createProviderJobSource(options)` — inject into the GPP gateway as the
  `JobSource`.
- `createProviderRuntime(options)` / `startProviderRuntime(options)` — build the
  provider client, job source and submission worker from explicit values and
  start only the submission loop. The caller owns configuration, shutdown and
  HTTP wiring.

No node is contacted and no score or credit is invented locally.

## 2. Provider reads and validation

`snapshotFor({ userId, rigId })` refreshes at most once per
`refreshIntervalMs` and shares a single in-flight refresh:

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

## 4. Root job

Every job is a root job on the selected assignment:

- `parent.tick = 0`
- `parent.index = 4294967295` (uint32 max)
- `parent.score = 4294967295`
- `parent.ann` = the identity's provider root ANN, exactly 34,816 bytes
- `task` = the verified `glyph-task-v1` descriptor above
- `nonce.min = context.nonceRules.kMin`, `nonce.max = context.nonceRules.kMax`
  (epoch 243: `0..255`); this is the pool search-index range, not the provider
  nonce.
- `algorithm = { id: "bpp9000", version: <configured scorer build> }`

Two different 32-byte values are intentionally kept apart:

| Field | Meaning |
| --- | --- |
| `job.seed` | Decoded provider assignment `publicKey` (32 bytes). This is the computor identity public key used by bpp9000 ant scoring. It is not random and not the epoch seed. |
| artifact `spectrumDigest` | The epoch mining/random-pool seed, returned as `JobSnapshot.epochMiningSeed` and loaded by both pool and miner scorer contexts. |

The root ANN response must match the leased assignment identity and the current
epoch. That is the only public-key binding the provider exposes: the assignment
supplies `identity` + `publicKey` together, and the root ANN is requested for
that identity.

`issuedAt = now` and `deadline = now + jobTtlMs`. The provider exposes no
wall-clock epoch bounds, so `EpochState.startsAt` / `endsAt` are a local
observation window (`max(jobTtlMs, refreshIntervalMs * 2)`), not invented
provider epoch timestamps.

## 5. Identity leases

`provider_identity_leases` maps `(identity, epoch)` to one rig. The primary key
is the concurrency guarantee: a second rig cannot acquire an unexpired lease.
The owning rig refreshes the lease on each snapshot; an abandoned lease expires
after `leaseTtlMs` and can be taken over.

Eligible seeds are `live && shouldMineFor` with a valid 32-byte `publicKey`,
ordered by `priority` then identity. Each rig tries candidates starting at a
stable hash of its `rigId`. If all candidates are leased, the rig receives no
job (it queues) rather than sharing an identity concurrently. Fewer identities
than rigs therefore produce deterministic queueing, not double assignment.

## 6. Lifecycle

1. **Refresh** provider state and validate the epoch fingerprint.
2. **Retire** managed jobs whose epoch is older, whose anchor tick is behind the
   current anchor, whose deadline has passed, or whose phase left `mining`.
   Cancellation touches only jobs recorded in `provider_job_identities`.
3. **Lease** one eligible identity to the requesting rig for the epoch.
4. **Fetch/cache** the identity root ANN and the task artifact for
   `(epoch, anchorTick, hashes)`.
5. **Build** the root job, persist it with `miningStore.saveJob`, and persist
   `provider_job_identities` (`jobId -> identity/epoch/rig/user/anchor/threshold`).
   A re-issued job for the same identity/anchor retires the previous one.
6. **Serve** `epoch`, `difficulty`, `job`, and `epochMiningSeed` as the GPP
   snapshot. Jobs are cached by `(epoch, anchorTick, identity)` while their
   deadline is live.
7. **Accept** shares through the gateway. The pool scorer decides acceptance
   with the same job inputs and the epoch mining seed.
8. **Submit** accepted, non-final shares once (see below).
9. **Finalize** the share only from a provider verdict.

`saveJob` is idempotent for identical content and fails if a job ID is re-issued
with different content. A new epoch or anchor always produces a new job ID.

## 7. Score and threshold direction

bpp9000 score is an **error count**. Lower is better.

- Provider acceptance: `score <= provider threshold` (context `threshold`, 4350
  at epoch 243).
- `job.thresholds.pool` carries that error-count maximum.
- `job.thresholds.network` carries the provider `advanceThreshold`.
- `difficulty.pool` and `difficulty.network` expose the same values.

The submission worker re-checks `score <= pool threshold` before submitting, so
a stale or incorrect gateway comparison can never submit a known-unacceptable
solution. Above-threshold shares are finalized as `rejected` with
`SCORE_ABOVE_THRESHOLD` and receive no credit.

## 8. Provider submission and exactly-once rules

`provider_submissions` is the durable journal. A row is inserted before the
network call and survives restarts.

- **Nonce**: provider `nonce` is `hex(share.solution)`, the full 32-byte Qubic
  nonce (64 hex characters). GPP/1 `share.nonce` is only the uint64
  search-index/dedup hint and is never sent to the provider or truncated into
  the nonce.
- **Dedup**: by SHA-256 of the solution. `provider_submissions.solution_hash` is
  unique in addition to the gateway's `(jobId, solution_hash)` share dedup. A
  second share with the same solution is finalized `rejected` with
  `SHARE_DUPLICATE`/`duplicate: true` and receives no credit.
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
- **Accepted**: record a final provider verdict with `status = accepted`, the
  provider status/verdict, dedup reference, provider score when available (via
  lookup), and `credit = the share's verified score`. Only accepted verdicts
  credit.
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
| Score above provider maximum | Final `rejected` / `SCORE_ABOVE_THRESHOLD`, no provider call, no credit. |
| Unknown submit outcome | Same idempotency key retried; never a new submission key. |
| Duplicate solution | One provider submission; later duplicates final with no credit. |

## 10. Persistence

| Table | Purpose |
| --- | --- |
| `jobs`, `shares`, `verdicts`, `task_artifacts` | Shared mining/GPP persistence owned by the mining slice. |
| `provider_identity_leases` | Durable epoch-scoped identity leases. |
| `provider_job_identities` | Durable `jobId -> provider identity` mapping and threshold. |
| `provider_submissions` | Durable submission journal, idempotency key, solution hash, verdict and backoff state. |

Artifacts are content-addressed and reverified on read. Provider tokens are not
persisted by this module.

## 11. Tests

`test/jobs` runs against a mock HTTP provider serving the recorded epoch-243
fixtures and a local Postgres. Coverage includes job construction from fixtures,
artifact hash/size verification, epoch/anchor staleness, identity leases and
queueing, duplicate solutions, accepted/rejected/duplicate verdicts, 5xx
backoff with restart idempotency, 409 staleness, above-threshold rejection, and
pending-verdict lookup without resubmission. No test submits to the live
provider.
