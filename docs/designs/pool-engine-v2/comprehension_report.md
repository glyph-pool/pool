# Stage 6 Comprehension Report

## Paraphrase

The design reorganizes the pool into identity allocation, parent scheduling, and bounded share execution. It replaces static cohorts and process-local locks with durable state, defines records as `(shift, error, tick)`, and adds simulation/A-B. Deployment can remain one process, but correctness must move to Postgres/Redis.

## Blockers

1. Goal "every eligible identity receives work" is unreachable under "empty unpinned identities get no root job" and "explore unscored identities".
2. Eligibility is declared exhaustive, then extended by prediction candidates with no acceptance test modeled.
3. Record comparator is incomplete: `tick` is in the tuple but has no ordering role; equal `(shift,error)` improvement is undefined.
4. No ownership matrix for durable tables.
5. No risks section.

## Required Clarifications

- Define whether root bootstrap is bounded or empty identities are excluded from the goal.
- Define the exact record predicate, including tick ties.
- Define the writer of every new field.
