# Engine fit review — pool

**Scope:** `pool/src/engine/**` (domain modules, `schema.ts`, `store.ts`, migration `0014`), checked against `src/jobs`, `src/mining`, `src/provider`, `src/scoring`, `src/runtime`, and the Python prototype in `/tmp/pool-engine-main/engine/`.
**Method:** static review; no code or tests were run. The reviewer is read-only; this content is intended for `pool/docs/designs/engine-fit-review.md`.

**Verdict:** the pure algorithms are close ports — allocator math, doctor ladder timing, walker replay/verify/silent-failover/root-variant logic, greedy beam, and craft replay-before-accept all match their prototype counterparts. Integration is not safe yet. The engine assumes a pool-owned search fleet with per-line jobs and worker-reported scores; the pool is a provider-backed GPP/1 share pool with external rigs, identity leases, and asynchronous HTTP scoring. The new schema and `EngineStore` make persistence possible but are not referenced by any runtime, so every engine table stays empty.

## Findings (ordered by severity)

### BLOCKER B1 — The worker/lane model has no pool counterpart and conflicts with identity leases
`src/engine/allocator.ts` (`laneTargets`, `planMoves`) distributes a pool-owned worker set across line IDs, moves workers between lanes, and parks spares on `idle`. `src/engine/schema.ts` backs this with `engine_workers(rig_id, lane)` and claims “the GPP gateway reads the lane for a rig.”

The current pool does not own worker assignment. Rigs are external credentials (`src/rigs/schema.ts`), and `src/jobs/provider-source.ts` `#leaseIdentity` binds **one identity to one rig per epoch** through `provider_identity_leases` (`src/jobs/leases.ts`, primary key `(identity, epoch)`). `#jobFor` issues one job per identity at a time, replaces the previous job, and `#snapshotFor` serves a single snapshot to the requesting rig. `docs/JOBS.md §5` states the same lease invariant. No code reads `engine_workers`; `src/mining/gateway.ts` only calls `jobSource.snapshotFor` and never a lane lookup. `EngineStore.assignWorker` has no caller.

Consequences: the allocator’s floor/spare distribution to lines cannot be applied to miner rigs. Applying it would either violate the lease (two rigs on one identity) or contradict `#jobFor` (multiple jobs for one identity). If “workers” means internal CUDA/scoring workers instead, there is no registry for them; `engine_workers.rig_id` is typed `text` and has no FK to `rigs.id` (`uuid`).

**Fix:** decide explicitly whether the engine controls miner rigs or an internal search fleet. If miner rigs: make lane allocation an identity-level assignment capped at one rig per identity, keep `provider_identity_leases` as the sole concurrency authority, and either remove `engine_workers` or add a real gateway consumer with a `uuid` FK. If internal workers: add a separate fleet registry and job protocol; do not key it by `rig_id`.

### BLOCKER B2 — Walker job posting/results cannot be implemented through the provider job source
`src/engine/walker.ts` `WalkerPool.postJob(line, payload, params)` expects a job created from the walker’s current payload and arbitrary params; `results(jobId, since)` expects worker-reported `(seed, error)` results. `#post`/`#ingest` depend on both.

The pool’s job creation is provider-driven: `ProviderJobSource.#jobFor` builds a `MiningJob` from provider state, and `#selectParent` chooses the parent from the provider tree — it accepts no engine payload, tip, or params. Root is used only when the provider tree is empty. Jobs are cached per identity, issued only when a rig calls `snapshotFor`, replaced on a new job, and spaced by `identityJobIntervalMs`. `JobPayload` (`src/protocol/messages.ts`) has no params or variant field. Therefore:

- a walker line cannot make the job descend from its tip; the provider source picks the parent independently;
- root search cannot force a root job once the provider tree is non-empty;
- root variants have no GPP/1 representation;
- `told` can be at most one rig, so the multi-worker lane semantics do not exist;
- `MiningStore` (`src/mining/store.ts`) has no per-job result feed. Shares are submitted by rigs, scored asynchronously, and stored per user/job; `replayVerdicts` is a per-user verdict replay, not a walker result stream.

**Fix:** define a line/job adapter before porting any Qubic walker. It must either (a) create provider-valid jobs for a given line/tip, persisting `engine_line_id` on the job, and expose accepted shares since a cursor as results; or (b) change the walker to adopt provider-selected parents as its tips. Accepted shares map to `seed = hex(solution)`, `error` from score/shift, and `worker` from the job’s `rig_id`. Do not bypass `ProviderJobSource` and `providerJobIdentities`; that would invent provider behavior.

### BLOCKER B3 — Domain hooks are synchronous; the pool scorer is asynchronous HTTP
`WalkerProblem.error/replay`, `PlannerProblem.error/apply/candidateDesigns`, and `CraftProblem.replay` are synchronous. `src/scoring/client.ts` `ScorerHttpClient.score` and `src/scoring/share-scorer.ts` `scoreShare` are `async`, and `docs/ARCHITECTURE.md §7` states the pool calls the scorer over HTTP (the native FFI scorer is the miner’s path, not the pool process).

A scorer-backed Qubic problem cannot implement the current interfaces: `#ingest` calls `replay` synchronously, `GreedyPlanner.plan` calls `error`/`apply` synchronously, and `CraftQueue.craftChild` replays synchronously. The only way to use the deployed scorer is a precomputed synchronous probe cache, whose staleness, budget, and failure semantics are not defined.

**Fix:** make the problem/planner/craft verification APIs asynchronous (`Promise`), or introduce an explicit probe cache with a documented refresh/budget contract. This is a prerequisite for the README’s “QubicPlanner/QubicCrafter next layer.”

### BLOCKER B4 — Pool acceptance cannot be expressed by a single `error` scalar
The pool’s acceptance is rating-based: `src/mining/job.ts` `evaluateShareRating` requires the child to clear the frame-0 floor (`shift > 0 || score <= threshold`), stay within the shift limit, and, for non-root children, strictly beat the parent re-rated on the child’s task data. `ratingBeatsParent` ranks **shift first, then lower score**.

The engine collapses this to one number: `EngineLine.tipError`, `engine_nodes.error`, and `WalkerHooks.maxChildError` / `CraftHooks.maxChildError` return only a scalar. The walker accepts root results by `error <= limit` and walk results by `error < parent.error`; that is not the provider’s floor/shift/parent rule. It can walk a low-score child with lower shift that the provider rejects, and it can rank tips differently from the provider. `WalkerNode` also has no `chainRef` field, although `engine_nodes.chain_ref` exists; the prototype passes the parent’s chain ref to `max_child_error`, while `walker.ts #limit` passes the local node ID. The chain hook therefore cannot reproduce the prototype’s root acceptance check.

**Fix:** carry a rating (`score`, `shift`, and parent rating where needed) in engine nodes/lines and expose an acceptance hook that returns the provider decision, not an error ceiling. Map root acceptance to `clearsRatingFloor`, not `error <= limit`. Add `chainRef` to `WalkerNode` and to `EngineStore` mapping, and pass it to `maxChildError`.

### BLOCKER B5 — No runtime/adapters reference the engine; persistence exists only as dead tables
`src/engine/store.ts` (`EngineStore`) implements `WalkerStore`, and `drizzle/0014_wonderful_tarantula.sql` creates `engine_identities`, `engine_nodes`, `engine_lines`, `engine_plans`, `engine_episodes`, `engine_events`, and `engine_workers`; `src/db/schema.ts` exports the schema. But no production module imports `EngineStore`, no engine runtime exists in `src/runtime`, no engine configuration is added to `src/config.ts`, no metrics mention engine state, and `src/runtime/operator.ts` merely counts the tables.

There is no adapter for `WalkerPool`, `CraftWorker`, `DoctorPolicy`, `PlannerProblem`, `WalkerProblem`, `WalkerHooks`, `CraftHooks`, `Planner`, line management, or plan execution. `src/engine` has no `index.ts` barrel, and `docs/ARCHITECTURE.md §9` does not list it under module ownership. Consequently every engine table remains empty and the operator’s engine counts are always zero. The README’s “Ported and tested” table overstates readiness and does not mention `schema.ts`, `store.ts`, the missing line manager, or the missing submitter.

**Fix:** add a real engine runtime composition (cadence, walker supervision, craft slots, doctor ticks, plan execution, shutdown) and wire it into `src/runtime`, or mark the module experimental and exclude it from production docs/operator until the scope decision is made. Add contract tests for the store against the real schema.

## Major findings

**M1 — `CraftStore` is synchronous; `EngineStore` is asynchronous.** `src/engine/crafter.ts` declares `CraftStore.node`/`addNode` as synchronous while `src/engine/store.ts` returns promises for all methods. The only store cannot satisfy the craft interface. A cast would make `existing` a truthy promise and silently skip insertion. Make `CraftStore` async (mirroring `WalkerStore`) and await it in `craftChild`; update tests.

**M2 — Craft worker slot selection can reuse a busy worker.** `CraftQueue.#drain` in `src/engine/crafter.ts` selects `workers[#active % workers.length]`. `#active` counts outstanding jobs, not per-worker occupancy, so after one job completes, a new job can be dispatched to a worker that is still busy while another worker is idle. The prototype starts one loop per configured slot (`crafting.py _slot`). Track per-worker busy state or model slots explicitly.

**M3 — Node identity is not canonical across storage/reload.** `walker.ts defaultNodeId` uses `JSON.stringify` without sorted keys; the prototype uses `json.dumps(..., sort_keys=True)`. `store.ts addNode` stores `seed` as `text` (`String(input.seed)`) and `params` as `jsonb`; `mapNode` returns the seed as a string and Postgres may reorder JSON keys. A numeric seed becomes `"1"` after reload, changing replay semantics, and params key order can change the recomputed ID. IDs are the dedup key (`onConflictDoNothing`). Use a canonical serializer with sorted keys and a typed seed encoding, and compute IDs in one shared helper.

**M4 — `tagNode` is not idempotent.** `EngineStore.tagNode` appends unconditionally. `Walker#afterNoGain` calls it on every no-gain poll once `silentWalks` is reached, so a node’s comma-separated `tags` grow without bound and the row is rewritten each poll. The prototype’s `Store.tag` checks for an existing tag. Only append on transition or make the update conditional.

**M5 — Doctor boost state is missing, so the allocator weight contract has no caller.** `EngineIdentity.weight` is documented as “configured weight, multiplied by the doctor boost by the caller,” and `DoctorConfig.boost` exists, but `doctorTick` returns no boost action/state, the default ladders omit the prototype’s `boost` rung, and `engine_identities` has no boost column. The prototype keeps `Doctor.boosts` and clears it on “improved”; nothing here can read, set, or clear it. Add a boost column or return an explicit boost action with value, expose get/set/clear, and include it when loading identities.

**M6 — Doctor view and policy are incomplete.** `DoctorView` lacks `priority`, although `DoctorPolicy.priority(view)` exists; Python’s `SimplePolicy.priority` reads `view["priority"]`. `doctorTick` never calls `freshStart` or `priority` — only `classify` — so those interface methods are currently dead. `EngineStore` exposes `engine_lines.last_gain_at` in the schema but `mapLine` drops it, so the adapter cannot build `DoctorView.lastGainAt`; there is no helper for `children`, `bestError`, or `lineStarts` either. The prototype’s default `SimplePolicy` (`fresh_margin = 100`, root/coupled/stalled classification) is not ported, so `doctorTick` has no usable default policy.

**M7 — The line manager, plan runner, and submitter were not ported.** The prototype has `lines.py` (per-identity line cap, retirement by tip error, walker supervision/restart, lane drop), `plans.py PlanRunner` (request dedup with `replan_after_s`, `min_gain` stash decision, planner slots, `exec_cap`, step execution via `craft_child`, final line creation), and a submitter with a `submits` table. None of these exist. `planner.ts` ports only `GreedyPlanner` from `defaults.py`, not `plans.py`; the README’s `plans.py` row is misleading. Doctor ladders contain `plan`/`plan_decoupled`, and `engine_plans`/`engine_episodes` exist, but nothing writes or executes plans; lines can accumulate without a cap because only `addLine`/`setLine` exist.

**M8 — Identity source duplication, epoch drift, and inverted ordering.** `engine_identities` duplicates provider truth: `provider_assignments` already holds priority, `live`, `qualified`, and `shouldMineFor` per epoch, and `ProviderJobSource.#fetchState` filters seeds to `live && shouldMineFor`. `EngineStore.identities()` selects every enabled row, with no epoch, no sync time, and no `unique(provider_identity)`. A provider identity that stops being assigned can remain enabled in the engine. Priority direction is also unresolved: the provider source sorts seeds ascending by `priority` (`#fetchState`), while the allocator sorts identities descending (`laneTargets`). If the provider’s numeric priority is “lower is better,” the allocator allocates the best workers to the worst seats.

**Fix:** derive the engine identity set from current `provider_assignments` (or run a sync/disable job), add uniqueness on `provider_identity` and an epoch/synced timestamp, and define the priority mapping explicitly. Do not let `engine_identities` become an independent eligibility authority.

**M9 — Accepted engine nodes have no submission path or journal.** The prototype walker enqueues nodes to a submitter backed by a `submits` table with status/ref/retry/next-attempt fields. The TS `WalkerHooks.enqueue` has no consumer, `engine_nodes` has no submission state, and the only production submission path is `ProviderSubmissionWorker`, which scans `shares` and requires a share, solution, job identity, and provider verdict. Engine-created nodes cannot become shares without a rig. Either port the submitter/journal and define how a node becomes a provider solution, or explicitly make the engine local-only and remove `enqueue` from the contract.

**M10 — Missing decoupler/root-variant interfaces and no GPP representation for variants.** The README promises `Decoupler`, `QubicPlanner`, `QubicCrafter`, and `RootVariants` adapters next, but there is no `Decoupler` interface at all, root variants are an optional `WalkerProblem` method rather than a hook, and doctor rungs such as `decouple`/`plan_decoupled` have no handler contract. `jobParams` returns arbitrary params, but the GPP job payload has no params/variant field, so variants can only be server-side job selection behavior. Define these interfaces or remove the claims/rungs.

## Schema needs

The migration and Drizzle schema already exist; the following are gaps relative to the intended engine, not “create from scratch” items.

| Area | Need | Reason |
|---|---|---|
| `provider_job_identities` | Add nullable `engine_line_id` (and optionally `engine_node_id`) plus an index; or add an `engine_line_jobs` mapping table. | A line cannot see which accepted shares belong to it; `WalkerPool.results` has no attribution. |
| `engine_identities` | `unique(provider_identity)`; `epoch`/`synced_at`; boost value or a separate `engine_boosts` table; documented priority direction. | Prevents two engine names pointing at one provider identity, stale eligibility across epochs, and the missing doctor boost. |
| `engine_nodes` | Store rating components (`score`, `shift`), not only `error`; expose `chain_ref` in `WalkerNode`; add `job_id`; canonical `seed`/`params` encoding; FK `identity -> engine_identities.name`; index `(identity, line, error)`. | Acceptance/ranking requires shift; lineage to jobs/shares requires `job_id`; dedup requires canonical IDs; `nodesBelow` scans identity+line+error. |
| `engine_lines` | Expose `last_gain_at` through the store/domain type; FK `identity -> engine_identities.name`; include the line cap/retirement policy. | Doctor stall detection cannot read it; orphan lines accumulate. |
| `engine_workers` | Either drop it or use `uuid` referencing `rigs.id` with a real gateway consumer. | Current `text` key has no FK and no reader; the comment claims behavior that does not exist. |
| `engine_plans` | Add `(start, created_at)` index and an `updated_at`/state timestamp; define state values for `stashed/no_gain/running/superseded/done/stopped`. | `PlanRunner` needs replan dedup and state transitions; only a `state` index exists. |
| `engine_submits` | Add a submit journal if the prototype submitter is ported; otherwise document that submissions are share-only. | Prototype has `submits`; engine nodes have no submission lifecycle. |
| Constraints | Check constraints for `engine_lines.kind/state` and `engine_plans.state`; FKs for node parent/line; cascade behavior. | Unknown values are currently silently coerced in `mapLine`. |
| Migration | Add a follow-up `0015` for these changes; update `runtime/operator.ts` if new tables are counted. | `0014` is already in the journal. |

## Duplicated concepts

- `engine_identities` vs `provider_assignments`: priority, eligibility (`enabled` vs `live/qualified/shouldMineFor`), and epoch.
- `engine_workers` lane vs `provider_identity_leases`: two incompatible notions of “which rig works on which identity.”
- `engine_nodes`/`engine_lines` tip tree vs the provider tree (`providerParentStates`, `providerJobIdentities.parent*`): two candidate trees with different acceptance rules; the provider remains authoritative.
- `error` vs `(score, shift)` rating: one scalar in engine types/schema, two values in `mining/job.ts` and the scorer.
- Line `variant`/`jobParams` vs GPP `JobPayload`: variants exist only server-side.
- `EngineLine.tipError` vs `engine_nodes.error`: duplicated tip error that can go stale relative to the store.
- `Seed` declared in both `walker.ts` and `crafter.ts`; should be one type.
- `last_gain_at` in schema vs absent from `WalkerLine`; `setLine` updates it implicitly while nothing reads it.
- Doctor `priority` vs `EngineIdentity.priority`: the policy view does not carry it even though the allocator uses it.

## Dead-code risk

- `EngineStore` has no production caller; the engine schema is exported only through `src/db/schema.ts`; `runtime/operator.ts` counts tables that no runtime writes.
- Unused `EngineStore` methods: `staleLines`, `liveNodesSince`, `recentEvents`, `plans`, `addPlan`, `episodes`, `upsertIdentity`, `assignWorker`, `workers`; no engine runtime or tests exercise them.
- Unused engine API/fields: `DoctorConfig.decoupleTries`, `stepBackDepth`, `boost`; `DoctorPolicy.freshStart`/`priority` (not called by `doctorTick`); `DoctorAction.kind "wait"` (never returned); `EngineLine.createdAt`; `CraftQueue.reject` (never called); `CraftRequest.budgetMs` (passed but not enforced client-side); `defaultNodeId` (tests inject `nodeId`).
- `CraftStore` cannot be satisfied by `EngineStore`, so the craft queue is effectively test-only.
- README: the `plans.py` row describes `PlanRunner`, but only `defaults.py GreedyPlanner` was ported; `schema.ts`/`store.ts` are absent from the table; the “scorer already exposes `ann_shape` and exact `probe`” claim is not true in this repo — `src/scoring/client.ts` exposes `score`, `scoreBatch`, `health`, `ready`, and `share-scorer.ts` exposes `scoreShare`/`scoreShares`.
- `docs/ARCHITECTURE.md §9` omits `src/engine`; its statement that only `src/observability` and `src/payouts` lack runtime modules is no longer accurate.
- No tests cover `EngineStore` or migration `0014`; engine tests use fake stores and one craft worker, so the slot bug is invisible.

## Parity audit vs the prototype

| Area | Parity | Notes |
|---|---|---|
| Allocator floor/weight/root cap | Match | Math matches for positive weights; TS requires precomputed `priority`, `weight`, and `tipError`. Move selection differs: prototype `spare.pop()` vs TS `spare.shift()`, so the moved worker IDs differ though the count is minimal. |
| Allocator movement minimality | Match in count | Same keep-first-sorted logic; no runtime loop/cadence. |
| Doctor ladder timing / improved exit | Match | `minGain` improvement check, rung timing, exhaustion/restart match. Missing view fields, boost state, side effects, default policy. |
| Walker replay / verify / tip / silent failover / root variants | Logic matches | Async conversion is correct; differences are chain ref, submitter, node-ID canonicalization, implicit `lastGainAt`, root-variant hook location, and broad error catch. |
| Greedy planner beam | Match | Same beam/width/depth and predicted sequence; `Plan` lacks `final` needed by `PlanRunner`; catches all errors instead of `NotImplementedError`. |
| Crafter priority + replay-before-accept | Match | Same priority ordering and best verified seed; slot dispatch bug; sync store mismatch; no `jobParams` fallback; no stats. |
| Defaults | Partial | Only `GreedyPlanner`; `SimplePolicy`, `NoDecoupler`, `PlainRootVariants`, `DryChain` are absent. |
| Line manager / PlanRunner / submitter | Not ported | `lines.py`, `plans.py` `PlanRunner`, and the submitter/`submits` table have no TS counterpart. |

## Recommended sequence

1. **Product decision:** is the engine (a) a controller of miner rigs, or (b) an internal search fleet? This determines the allocator, `engine_workers`, and job routing. Do not proceed on both assumptions.
2. **Define the integration contract:** async problem/scorer boundary; rating (`score` + `shift`) instead of scalar error; line↔job attribution; accepted-share result feed; chain-ref passing; root acceptance via `evaluateShareRating`.
3. **Port or delete the missing orchestration:** `Lines` manager (cap/supervision), `PlanRunner`, and submitter; otherwise remove the corresponding rungs, tables, and README claims.
4. **Fix invariants:** async `CraftStore` + slot tracking; canonical node IDs/typed seeds; idempotent tags; doctor boost/view/default policy; identity sync and priority direction.
5. **Extend the schema** per the table above and wire the runtime (config, shutdown, metrics, operator/readiness), with a store test against the real migration.