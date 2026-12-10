# Engine domain

Ported from the pool-engine prototype. This directory is the domain layer: it
does not open sockets, call a provider or own a process. Adapters supply the
problem, store, pool and clock.

| Module | Prototype source | Status |
|---|---|---|
| `allocator.ts` | `engine/allocator.py` | Ported and tested |
| `doctor.ts` | `engine/doctor.py` | Ported and tested |
| `walker.ts` | `engine/walker.py` | Ported and tested |
| `planner.ts` | `engine/plans.py`, `engine/defaults.py` GreedyPlanner | Ported and tested |
| `crafter.ts` | `engine/crafting.py` | Ported and tested |

The Qubic-specific `Decoupler`, `QubicPlanner`, `QubicCrafter` and
`RootVariants` adapters are the next layer. The scorer already exposes
`ann_shape` and exact `probe` for the decoupling planner; the CUDA batch scorer
is independent of this domain.
