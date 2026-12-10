# Engine domain port review

Scope: `pool/src/engine/**` (allocator, doctor, walker, planner, crafter, types, and the
uncommitted `store.ts` / `schema.ts`) against the `pool-engine` prototype's
`engine/{allocator,doctor,walker,plans,crafting,defaults}.py`, plus the boundary in
`.github/docs/designs/pool-engine-port.md` and `src/engine/README.md`.

Read-only review. No production file was changed. Every claim below was checked by reading both
sides; nothing was executed.

## Verdict

The allocator, the doctor state machine and the greedy planner beam are faithful ports of the
prototype. The walker and the craft queue are not: the craft queue's worker selection breaks the
prototype's slot fan-out, and the walker's node identity is no longer canonical, which defeats the
dedupe that both walk and craft paths depend on. The port also assumes a lane job/results transport
and a submission adapter that do not exist in this repository, so the domain cannot run yet. Details
are ordered by severity below.

## Findings

### 1. CraftQueue dispatches to a worker that is already busy (P1)

Path: `src/engine/crafter.ts` (`#drain`).

`#active` counts in-flight craft jobs, but it is also used as the worker index:

```
const worker = this.#workers[this.#active % this.#workers.length];
```

When jobs are submitted sequentially (`#active` is 0 at dispatch), the modulo always selects
`#workers[0]`, so every such craft job is pinned to the first worker and the other workers never
receive a job. With two or more concurrent jobs, whichever job completes first decrements `#active` to 1 and
the following dispatch selects `#workers[1]` even when that worker is still busy and `#workers[0]`
is free. The total in-flight count stays bounded, but a single worker can receive several concurrent
`craft()` calls while its siblings idle.

The prototype starts one `_slot` task per configured slot (`crafting.py` `start()`/`_slot()`), so a
worker never receives more than its slot count. The port's own reason for existing (spread jobs over
every worker) is lost, and a worker implementation that keeps per-host state or enforces its own slot
limit will break. The existing test uses one worker (`crafter.test.ts`), which hides this.

Fix: track free workers by id instead of deriving an index from the in-flight count.

```ts
  readonly #busy = new Set<string>();

  #drain(): void {
    for (;;) {
      const worker = this.#workers.find((candidate) => !this.#busy.has(candidate.id));
      const pending = this.#pending[0];
      if (!worker || !pending) return;
      this.#pending.shift();
      this.#busy.add(worker.id);
      void worker
        .craft(pending.request)
        .then((seeds) => pending.resolve(seeds))
        .catch((error: unknown) => {
          this.#hooks.event("craft", pending.request.identity, `${worker.id}: ${String(error)}`);
          pending.resolve([]);
        })
        .finally(() => {
          this.#busy.delete(worker.id);
          this.#drain();
        });
    }
  }
```

### 2. Walker updates its parent before decoding it, and the failover path does not await it (P2)

Path: `src/engine/walker.ts` (`#setParent`, `#afterNoGain`).

`#setParent` assigns `#parent` and then calls `#problem.decode(node.payload)`:

```ts
this.#parent = node;
this.#payload = this.#problem.decode(node.payload);
this.#jobId = null;
this.#walks = node.silentWalks;
```

The prototype evaluates the right-hand side first (`walker.py`:
`self.parent, self.payload = node, self.e.problem.decode(node["payload"])`), so a decode failure
leaves the walker untouched. In the port a decode failure leaves `#parent` pointing at the candidate
while `#payload` and `#params` still belong to the old parent; the next `#ingest` would then replay
results from the old payload and hash children with the new parent id.

The failover call is also not awaited: `this.#setParent(candidates[0])` in `#afterNoGain` (the only
call site without `await`). Any throw inside `#setParent` therefore becomes an unhandled rejection
instead of reaching `run()`'s retry path, and the half-applied state above is retained.

Fix: decode before mutating, and await the failover call.

```ts
  async #setParent(node: WalkerNode): Promise<void> {
    const payload = this.#problem.decode(node.payload);
    this.#parent = node;
    this.#payload = payload;
    this.#jobId = null;
    this.#walks = node.silentWalks;
  }
```

and `await this.#setParent(candidates[0]);` in `#afterNoGain`.

### 3. Walker leaves async store writes unhandled (P2)

Path: `src/engine/walker.ts`; interface `src/engine/walker.ts` (`WalkerStore`).

When `WalkerStore` became promise-based, every `event(...)` call site was left fire-and-forget:
the retry event in `run()`'s catch, the "no rig on the lane" event in `#post`, the verify-drop event
and gain event in `#ingest`, and the root-variant event in `#afterNoGain`. `EngineStore.event` is a
database insert (`src/engine/store.ts`), so it rejects when the database is unavailable. The catch
path in `run()` exists precisely to survive failures, and it now schedules a second database write
whose rejection is unhandled; under the default Node/Bun unhandled-rejection policy that escalates an
outage into a process-level error, and the walker's own retry logic never sees it. The diagnostic
ordering is also no longer guaranteed relative to the state updates that follow.

Fix: await each event write, e.g.

```ts
      } catch (error) {
        await this.#store.event("warn", this.#identity, `line ${this.#lineId}: pool: ${String(error)}; retrying`);
        this.#jobId = null;
        await this.#hooks.sleep(10_000);
      }
```

and the same at the remaining four sites.

### 4. Node ids are not canonical, so the same (parent, seed, params) can hash differently (P2)

Path: `src/engine/walker.ts` (`defaultNodeId`, `#ingest` dedupe), `src/engine/crafter.ts`
(`craftChild` dedupe), `src/engine/store.ts` (`addNode`, `params` jsonb).

The prototype hashes `json.dumps([identity, parent, seed, params], sort_keys=True)`
(`walker.py` `node_id`), so the id is a content address over the mapping. The port hashes
`JSON.stringify([identity, parent, seed, params])`, which preserves object insertion order and has no
sort. Two writers of the same logical mapping therefore produce different ids: the walker builds
params through `jobParams` and the crafter through `craftParams` (separate hooks), and the store
persists `params` as Postgres `jsonb`, which normalises key order on the way back. A recomputed id
from stored params, or a craft child whose params were assembled in a different order than the walk
child's, will not match the existing node, so the `store.node(id)` check that both paths rely on to
avoid duplicate nodes/submissions misses.

The crafter also takes its own `nodeId` hook rather than using the exported `defaultNodeId`; the
prototype's crafter imports `node_id` from the walker so the two paths are guaranteed to agree. Two
independently supplied hash functions widen the same hole.

Fix: canonicalise keys recursively before hashing and have the crafter share the walker's function.

```ts
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function defaultNodeId(...): string {
  return createHash("sha1").update(canonical([identity, parent, seed, params])).digest("hex").slice(0, 16);
}
```

### 5. The engine assumes a lane job/results transport and submission enqueue that the pool does not have (P2)

Paths: `src/engine/walker.ts` (`WalkerPool`, `WalkerHooks.enqueue`), `src/engine/store.ts`
(`EngineStore`), `src/jobs/provider-source.ts`, `src/jobs/submission-worker.ts`.

The walker posts one job per lane and reads a lane-wide result stream (`postJob` returning
`{jobId, told}`, `results(jobId, since)` returning `{worker, seed, error, t}`). In this repository no
implementation of `WalkerPool` exists (the only occurrences are the interface and the test), no
caller constructs `EngineStore`, and the job path is per-rig provider work: `provider-source.ts`
issues a job per `epoch:identity` lease (`#jobFor`) and the submission worker consumes shares. The
only lane state in the repo is the unused `engine_workers.lane` column and the schema comment that
the GPP gateway will read it; nothing outside `src/engine` reads it today (the one accessor,
`EngineStore.workers()`, has no caller).

The prototype's `/job` and `/results` endpoints lived in the separate `pool_server.py`, which the
port deliberately does not bring along. So the walker, crafter and allocator cannot be exercised until
someone either extends the GPP/job path with lane jobs and a replay-result feed, or writes an adapter
that maps per-rig jobs and submitted shares onto this interface. Until then the engine tables stay
empty and `src/engine/README.md`'s "Ported and tested" status overstates readiness.

Fix: land the transport and submission adapters together with the domain (or mark the modules
explicitly as not yet wired in the README and the design doc), and decide whether `enqueue` may be
async. It is synchronous in the port while the target's durable submission path is a database write;
a fire-and-forget enqueue loses a verified child if the insert fails.

### 6. PlanRunner semantics are not ported (P3)

Paths: `src/engine/planner.ts` (`Plan`, `GreedyPlanner`), `src/engine/store.ts` (`addPlan`,
`plans`), `src/engine/schema.ts` (`engine_plans`), prototype `engine/plans.py` (`PlanRunner`).

Only the beam planner is ported. The prototype's plan acceptance gate (a plan is *stashed* only when
its predicted final error beats the identity's best by `min_gain`, otherwise recorded as `no_gain`),
the per-start-node replan suppression, and the executor (craft each step with priority 5, replay
before accept, stop on a step that cannot be crafted, start a walk line from the last node) are
absent. Nothing writes `engine_plans` (`addPlan` has no caller), and `Plan` has no `final` accessor,
so the doctor's `plan` / `plan_decoupled` rungs have no implementation. The design doc's invariant
"every plan step is a design with an exact predicted rating" is enforced nowhere.

Fix: port the acceptance gate and executor, or narrow the claim in `src/engine/README.md` and defer
the plan rungs explicitly.

### 7. The chain reference is dropped, changing `maxChildError` semantics (P3)

Paths: `src/engine/walker.ts` (`WalkerNode`, `WalkerHooks.maxChildError`), `src/engine/crafter.ts`
(`CraftHooks.maxChildError`), `src/engine/store.ts` (`mapNode`), `src/engine/schema.ts`
(`engine_nodes.chainRef`).

The prototype's `Chain.max_child_error(identity, parent_ref, parent_error)` receives the parent's
*chain reference* and the node table persists `chain_ref` after submission; crafting passes
`parent.get("chain_ref")`. The port's `WalkerNode` has no `chainRef`, `EngineStore.mapNode` does not
read the column, and both the walker and the crafter pass the local node id / parent object instead.
The `chain_ref` column exists in the schema and is never written or read. A chain whose accepted
child error depends on the on-chain parent reference (the adapter boundary the design doc says must
be reused) cannot express that dependency, and once submission exists the local id is not a
substitute.

Fix: add `chainRef` to `WalkerNode`, map it in `EngineStore`, pass it to `maxChildError`, and have
the submission adapter set it; or remove the column and parameter if the pool's chain needs neither.

### 8. Doctor policy/config members are declared but never used, and the boost has no carrier (P3)

Paths: `src/engine/doctor.ts` (`DoctorPolicy`, `DoctorConfig`), `src/engine/types.ts`.

`DoctorPolicy.freshStart` and `DoctorPolicy.priority` are never called by `doctorTick`, and
`DoctorConfig.stepBackDepth`, `decoupleTries` and `boost` are never read. In the prototype
`policy.priority` drives allocation, `policy.fresh_start` selects the `fresh_line` start, and the
other three parameterise the `step_back`, `decouple` and `boost` rungs. The port moves rung side
effects to the adapter, but `doctorTick` returns only `{kind, rung, rungIndex, rungCount}`; the
adapter receives neither the view nor the policy, so an implementation that supplies `freshStart`
sees it silently ignored. The doctor's boost has no route to the allocator either: the allocator
takes a precomputed `weight`, and nothing multiplies in the boost or clears it when the episode ends
with `improved`/`restart`.

Fix: either execute the policy hooks from the rung dispatcher and expose the boost in the decision,
or remove these members from the domain interfaces and document that rung effects, including boost
tracking, belong to the adapter.

### 9. Reactivating a line keeps its old gain timestamp (P3)

Path: `src/engine/store.ts` (`addLine`), prototype `engine/store.py` (`add_line`).

The prototype uses `INSERT OR REPLACE` and writes `created = now, last_gain_t = now`, so a line id
that is reused after retirement starts fresh. The port's `onConflictDoUpdate` sets only
`state/start/tip/variant`; `last_gain_at` and `created_at` keep their old values. The prototype's
line ids are derived from the active-line count (`lines.py` `add`), so reuse of an id after a
retire is expected, not theoretical. A reactivated line then looks stalled to the doctor
(`EngineStore.staleLines`) before it has walked anything.

Fix: reset both timestamps in the conflict update.

```ts
      .onConflictDoUpdate({
        target: engineLines.id,
        set: {
          state: "active",
          kind: input.kind,
          start: input.start,
          tip: input.start,
          variant: input.variant,
          note: input.note ?? "",
          createdAt: new Date(),
          lastGainAt: new Date(),
        },
      })
```

### 10. GreedyPlanner swallows every `apply` error as an empty plan (P3)

Path: `src/engine/planner.ts` (`plan`).

The prototype catches only `NotImplementedError` (the "Problem has no offline apply" signal) and
returns an empty `Plan`; any other exception propagates to `PlanRunner._plan_loop`, which logs
"planner failed" and stores no plan. The port catches everything:

```ts
try {
  candidate = this.#problem.apply(beam.payload, design);
} catch {
  return { startNode, steps: [], predicted: [] };
}
```

A real defect in one design's `apply`, or a malformed design, is therefore reported as "no gain" and
the beam's already-found improvements are discarded with no event. The caller cannot distinguish an
unsupported problem from a broken one.

Fix: make `apply` optional in `PlannerProblem` (mirroring `candidateDesigns`, whose default is an
empty list) and skip planning when it is absent, instead of catching arbitrary errors:

```ts
export interface PlannerProblem<P> {
  error(payload: P): number;
  candidateDesigns(payload: P, limit: number): Design[];
  apply?(payload: P, design: Design): P;
}
```

with an early `if (!this.#problem.apply) return { startNode, steps: [], predicted: [] };` in `plan`.

### 11. Walker treats a falsy payload as "no payload" (P3)

Path: `src/engine/walker.ts` (`#post`).

`#post` guards with `if (!this.#payload || !this.#parent) return;`, while `#ingest` correctly uses
`this.#payload === null`. `P` is generic; a Problem whose payload is a legal falsy value (`0`, `""`,
`false`) never gets a job posted: `#post` returns without setting `#jobId`, the loop sleeps and
continues, and the line idles forever with no event. The prototype has no such check.

Fix: `if (this.#payload === null || !this.#parent) return;`.

## Parity ledger (checked, matches the prototype)

| Area | Prototype | Port | Result |
|---|---|---|---|
| Allocator floor | one worker per identity, priority order (`allocator.py`) | `laneTargets` `active.slice(0, workerCount)` | matches |
| Allocator weight split | `int(spare * w / tw)`, receivers only (`allocator.py`) | same, `Math.floor` on the same receiver set | matches |
| Allocator remainder | one extra per receiving identity, priority order | same loop | matches |
| Per-line split | one per line sorted by tip error, remainder to the best line, root capped by `root_line_max` | `laneTargets` lines loop, `Math.max(0, rootLineMax - current)` | matches |
| Move minimality | excess workers go to under-target lanes, rest to `idle` | `planMoves` moves exactly the excess; only the spare-list end used differs | matches in move count |
| Doctor timing | `stalled_s`, `rung_s`, `rest_s`, `min_gain`, restart after `rung_s + rest_s` | identical thresholds in ms and identical branch order | matches |
| Doctor improvement exit | `best <= best_at_start - min_gain` ends the episode before any rung check | identical | matches (boost clearing is the adapter's, see finding 8) |
| Walker replay/verify | replay every result, drop when `abs(replay - reported) > 1e-9`, cap at `max_accept_per_poll` | identical, plus a finite-error filter that narrows only when the root limit itself is infinite | matches |
| Walker tip/kind | advance tip on the best new child, root line becomes a walk line | identical | matches |
| Walker silent failover | tag parent silent at `silent_walks`, take the lowest-error non-silent node within `failover_margin`, else exhaust | identical; `EngineStore.nodesBelow` provides `ORDER BY error LIMIT 1` | matches |
| Walker root variants | cycle variants at `root_variant_walks * (vi + 1)` | identical | matches |
| Planner beam | `candidate_designs` width, `beam`, `depth`, strict improvement, best tracking, budget checks | identical | matches except finding 10 |
| Crafter replay-before-accept | best seed under `max_child_error`, replay locally, dedupe by id, enqueue | identical order of operations | matches except findings 1, 4, 7 |
| Store depth/best/lowest/ancestors | parent depth + 1, `ORDER BY error, t`, limit, ancestor walk | `EngineStore` mirrors these | matches |

## Missing adapters / integration (beyond the findings above)

- No runner constructs `EngineStore`, starts `Walker`, calls `laneTargets`/`planMoves` or
  `doctorTick`; no lane job/results service exists, and no submission adapter implements
  `WalkerHooks.enqueue` / `CraftHooks.enqueue`.
- `EngineIdentity` (allocator input) carries `tipError` and `createdAt`; `WalkerLine`/`EngineStore`
  carry `tip` (a node id) and no tip error, so the allocator has no producer for its input. A join
  adapter (line + tip node -> `EngineLine`) is required and does not exist.
- `EngineStore.workers()` returns every `engine_workers` row regardless of whether the rig is
  connected. The prototype allocates from live connected workers (`pool.workers()`); allocating to
  disconnected rigs would strand lanes.
- `DoctorView.lastGainAt`/`stalledMs` have no builder. `EngineStore.staleLines(cutoff)` can identify
  candidates, but `WalkerLine`/`mapLine` drop `last_gain_at`, so an adapter cannot compute a real
  stall duration, only a cutoff membership.
- `Seed` is `number | string`. The prototype's seeds are exact Python integers, and the repository's
  nonce range is uint64 (`src/mining/schema.ts`). A seed above 2^53 passed as a `number` loses
  precision in `defaultNodeId`/`JSON.stringify` and on the JSON wire; adapters must carry seeds as
  strings (or a 64-bit-safe codec such as msgpackr).
- The engine directory (including `EngineStore`) is dead code today: no import outside
  `src/engine` except the table re-export in `src/db/schema.ts` and the counts in
  `src/runtime/operator.ts`. The migration and the operator route are the only wired pieces.

## Test coverage

- `allocator.test.ts` covers the floor, weight split, root cap and a single move case. It does not
  cover an under-provisioned fleet (more identities than workers), zero-weight or fractional weights,
  or a worker already idle.
- `doctor.test.ts` covers start threshold, improvement exit, ladder walk, exhaustion and restart.
  It does not cover an unknown cause falling back to `["wait"]`, a `bestAtStart` of null, or the
  restart boundary at exactly `rungMs + restMs`.
- `walker.test.ts` has one happy-path test (advance the tip). It does not cover replay mismatch
  drop, max-accept truncation, root variants, silent failover/exhaustion, duplicate-node dedupe,
  `defaultNodeId` determinism, or the async store contract's rejection paths; findings 2, 3, 4 and
  11 are all uncovered.
- `crafter.test.ts` uses one worker, so the slot bug (finding 1) is invisible; neither test asserts
  that two workers each receive at most one in-flight request.
- `planner.test.ts` covers the empty plan and a chained plan; it does not cover the budget cutoff or
  a throwing `apply`.

## Checked, no finding

- `allocator.ts`: the floor/weight/remainder algorithm, root cap and move count reproduce
  `allocator.py` exactly; the only intentional difference is that priority/weight (including the
  doctor boost) are inputs rather than live hook calls (finding 8 covers the missing boost carrier).
- `doctor.ts`: the state machine reproduces `doctor.py` including the branch order on the final rung
  (`exhausted` until `rungMs + restMs`, then `restart`) and the improvement check before the rung
  timer.
- `planner.ts`: beam width/depth, strict-improvement pruning, best-so-far tracking and the budget
  check placement match `defaults.py`; only the catch scope differs (finding 10).
- `walker.ts`: the max-accept sort/truncate, `1e-9` verification tolerance, tip-vs-child comparison,
  root-to-walk transition and silent-parent threshold all match `walker.py`.
- `crafter.ts`: the order (decode, derive params, request seeds, replay every seed, keep the best
  under the chain limit, dedupe, enqueue) matches `crafting.py`; only worker selection, node-id
  provenance and the chain-ref parameter differ (findings 1, 4, 7).
- `EngineStore.setLine` does write `last_gain_at` when the tip changes, so the walker's gain path
  does have a timestamp producer despite `WalkerLine` not exposing the field.
