> **Current (2026-12-12):** the simplified pipeline in `designs/pool-simplification/design_draft.md` is authoritative. The v2 design is archived history; the ported engine is removed.

# Pool share scoring

Status: implemented in `src/scoring`. The pool re-scores every submitted share before it submits
anything to the provider. Scoring is an HTTP call to the internal scorer service at `SCORER_URL`
(the Compose service listens on port 4100); the pool never loads the native library and never
fabricates a score when the service is unavailable. If `SCORER_URL` is unset, the mining runtime
stays degraded and issues no jobs. The TUI miner keeps using the Bun FFI path described in
[the scorer docs](../../scorer/docs/FFI.md); both paths implement the same
[scoring contract](../../scorer/docs/INTERFACE.md).

`src/scoring/` owns the pool side:

| Module | Responsibility |
| --- | --- |
| `client.ts` | MessagePack `/v1/score`, `/v1/score-batch`, `/healthz`, `/readyz`; timeouts, retries, strict response parsing |
| `canonical.ts` | Deterministic MessagePack task descriptor and `task_hash` |
| `share-scorer.ts` | `HttpShareScorer implements ShareScorer`; artifact verification and request mapping |
| `errors.ts` | Typed failures mapped onto the gateway's `ScorerUnavailableError` / `ShareInvalidError` boundary |

## Building a request

`HttpShareScorer.scoreShare({ job, solution, epochMiningSeed?, shiftLimit? })` performs the
following, in order. Any failure aborts the request; nothing is submitted and no verdict is
recorded.

1. **Shape checks.** `job.seed` and `job.anchor.digest` are 32 bytes, `share.solution`
   (`nonce`) is exactly 32 bytes, and `job.parent.ann` is exactly 34,816 bytes.
2. **Artifact load.** The pool reads the artifact by `hex(job.task.artifactSha256)` from
   its own `TaskArtifactStore`. It never fetches `job.task.artifactUrl`. The stored bytes
   must match the job hash and size and decode as `glyph-task-v1`. A verified artifact is
   cached by content hash (bounded; the bytes are immutable).
3. **Cross-checks.** Artifact `epoch`, `anchorTick`, `topologyHash`, and `dataHash` must
   equal the job's epoch, `anchor.tick`, `task.topologyHash`, and `task.dataHash`.
   `snapshot.shiftLimit` and `snapshot.epochMiningSeed` (when present) must equal the
   artifact's `shiftLimit` and `spectrumDigest`. `job.parent.shift <= shiftLimit`.
4. **Nonce.** The full 32-byte Qubic nonce is validated locally: `nonce[0] == 1`, the low
   nibble of `nonce[1]` is `L` in 1..10, bits 4..5 are the wiring mode `2`, bits 6..7 are
   zero, and `nonce[2] <= kMax`. Bytes 3..31 are free entropy and are sent unchanged. The
   uint64 `share.nonce` is only a search hint; it never enters the request.
5. **Descriptor.** The task descriptor is exactly:

| Field | Source |
| --- | --- |
| `task_id` | `glyph-task-v1:<artifact sha256 hex>` (content address; the provider has no task id) |
| `task_hash` | SHA-256 of the canonical descriptor below |
| `epoch` | artifact `epoch` |
| `mining_seed` | `bin(32)` artifact `spectrumDigest` |
| `anchor_tick_digest` | `bin(32)` `job.anchor.digest` |
| `shift_limit` | artifact `shiftLimit` (0..168) |
| `max_mutations` | provider `nonceRules.kMax` carried as `job.nonce.max` (0..255) |
| `targets` | artifact `targets` decoded to one trit byte per character (`8760 + shift_limit`) |

   `task_hash` is **not** produced by the generic GPP MessagePack encoder. RFC 8949
   canonical ordering sorts map keys by their *encoded* bytes, so the fixstr length prefix
   decides the order (`epoch`, `targets`, `task_id`, `mining_seed`, `shift_limit`,
   `max_mutations`, `anchor_tick_digest`). `canonical.ts` implements that order and is
   checked against the pinned scorer's `task-hash` output in tests.

6. **Envelope.** `schema = 1`, `algorithm = "bpp9000"`, a unique `request_id` (1..64
   bytes), `deadline_ms` (1..30000, default 15000), and:

| Field | Source |
| --- | --- |
| `parent.ann` | `bin(34816)` `job.parent.ann` |
| `parent.shift` | `job.parent.shift` (0..168, `<= shift_limit`) |
| `public_key` | `bin(32)` `job.seed` — the computor identity key, **not** a mining seed |
| `nonce` | `bin(32)` the full `share.solution` |

## Reading the result

| Response | `ShareScore` |
| --- | --- |
| `score` (0..8760) | `score: bigint` (error count) |
| `shift` (0..168) | `shift` |
| `parent_error` / `parent_shift` | `parent: { score: bigint, shift }` |

`ranking_key` must equal `((0xFFFF - shift) << 16) | score`; a mismatch is a protocol
error. A `scored` result without `parent_error`/`parent_shift` is accepted only for a root
job (`parent.tick == 0 && parent.index == 0xFFFFFFFF`). A depth share that omits the parent
rating fails closed: the scorer has not proven the child improves on the parent re-rated on
this task data. `parent_error` is never replaced by the recorded `job.parent.score`.

### Why `score` is an error count

`score` is the number of wrong outputs in the graded 8,760-trit frame. Lower is better.
Shift is the number of advanced frames and wins first; equal shift is settled by the lower
error. A solution is eligible when `shift > 0 || score <= thresholds.pool` (the live
provider threshold is 4,350); a shifted solution may legitimately have a higher error. The
PPLNS weight transform must invert the error count and scale by shift
(`shareCreditWeight` in `src/mining/job.ts`); credit must never equal the raw error count.

The adapter returns `score`, `shift`, and the parent rating only. The gateway applies the
depth gate: `child.shift <= shift_limit`, `clearsFloor`, and a strict
`isBetterThan(parent_on_task)` for non-root shares.

## Failure modes

| Failure | Error | Gateway effect |
| --- | --- | --- |
| Artifact missing, hash/size/JSON invalid, job hash fields or epoch/anchor mismatch | `ScorerInputError` | `SCORER_UNAVAILABLE`; share not recorded |
| Wrong ANN length, parent shift above the limit, provider `kMax > 255` | `ScorerInputError` | `SCORER_UNAVAILABLE`; share not recorded |
| Non-canonical nonce (local check or scorer `invalid_nonce`) | `ScorerNonceInvalidError` (`ShareInvalidError`) | final `rejected` / `SHARE_INVALID` |
| Scorer `invalid_task`, `task_hash_mismatch`, `invalid_ann`, `invalid_parent_shift` | `ScorerInputError` | `SCORER_UNAVAILABLE`; share not recorded |
| Scorer `invalid_request` | `ScorerProtocolError` | `SCORER_UNAVAILABLE`; share not recorded |
| Scorer `walk_timeout` / `internal` | `ScorerUnavailableError` | retryable, not recorded |
| HTTP 504 or client timeout | `ScorerTimeoutError` | retryable, not recorded |
| 5xx / 429 exhausted, transport failure, wrong media type, bad schema/status/echo, body over the limit | `ScorerHttpError` / `ScorerTransportError` / `ScorerProtocolError` | retryable, not recorded |

Only a bad nonce is the miner's fault. Everything else leaves the share unrecorded so a
later retry can score it; the pool never records a guessed or zero score.

## Record gate

Scoring proves the child rating; it does not prove the child is worth a provider
submission. Before the provider call the submission worker reads the current
`identity_records` tuple for the identity/epoch. If no record exists, the best
observed `provider_parent_states` row is the fallback. A candidate that does not
strictly beat that tuple (higher shift, or equal shift and lower error) is
finalized `NOT_A_RECORD`; the provider is not called and the 1M QU deposit is
not risked. A provider-accepted solution advances the record only when its
receipt contains an on-chain commit.

### Retries, limits, and timeouts

- Defaults: 20 s per attempt, 3 attempts, full-jitter backoff 250 ms..2 s, response body
  capped at 1 MiB, request body capped at the scorer's 8 MiB.
- 5xx (except 504) and 429 are retried; `Retry-After` (seconds or HTTP date) is honoured
  up to the retry cap. 504 and request timeouts are not retried. The same body is resent;
  `request_id` is an idempotency label, not a cache key.
- `/readyz` returning 503 is reported as `{ ready: false, reason }`; `/healthz` returns the
  build identity and backend.

## Batching

`HttpShareScorer.scoreShares` accepts several shares and groups them by the exact
`(mining_seed, task_hash)` descriptor. Each item keeps its own `request_id`, parent ANN,
shift, and nonce; results are matched back by input position. Groups never mix different
task descriptors, and a group of one uses `/v1/score`. Batches are limited to 64 items and
per-item failures stay per-item (`invalid_nonce`, `invalid_ann`, ...).

## Security

The scorer is an unauthenticated internal service; it must be bound to a private
interface and never exposed publicly. The client sends no `Authorization` header, logs
nothing, and never includes the nonce, public key, ANN, mining seed, or request body in an
error message. Configuration is only `SCORER_URL`; the artifact URL is pool-derived and is
never fetched by the scoring path.
