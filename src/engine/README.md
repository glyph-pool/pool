# Engine domain

Ported from the pool-engine prototype. This directory is the domain layer: it
does not open sockets, call a provider or own a process. Adapters supply the
problem, store, pool and clock.

| Module | Prototype source | Status |
|---|---|---|
| `allocator.ts` | `engine/allocator.py` | Ported and tested |
| `doctor.ts` | `engine/doctor.py` | Ported and tested |
| `walker.ts` | `engine/walker.py` | Ported and tested; async store |
| `planner.ts` | `engine/plans.py`, GreedyPlanner | Beam ported; plan acceptance/executor still pending |
| `crafter.ts` | `engine/crafting.py` | Ported and tested |
| `schema.ts`, `store.ts` | `engine/store.py` | Postgres persistence, not yet wired to a runtime |

Integration is deliberately not claimed. The current pool is a provider-backed
GPP/1 share pool with one identity lease per rig; the prototype assumes
pool-owned lanes with per-line jobs and result streams. Before the engine can
run, the pool needs a line/job adapter and a result adapter. The review in
`docs/designs/engine-fit-review.md` records the blockers; do not start a
runtime against the current job source.

The scorer already exposes `ann_shape` and exact `probe`; the CUDA batch scorer
is independent of this domain.
