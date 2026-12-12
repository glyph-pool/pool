# Consolidated EGM Review

Status: NOT APPROVED.

## Must Resolve Before Implementation

1. Rename or extend every proposed table that collides with or duplicates live tables.
2. Define one authority for identity state, tree frontier, record tuple, policy arm, and share attempt.
3. Separate provider acceptance from record eligibility.
4. Define bounded root bootstrap or remove the "every identity" goal.
5. Define exact record comparator including tick ties.
6. Define exact atomic parent-claim transaction and state machine.
7. Define schema, indexes, constraints, enums, API signatures.
8. Define numeric policy values and config keys.
9. Reorder phases so durable claims land before increased concurrency.
10. Add queue migration/cutover, backfill, rollback.
11. Add Risks & Mitigations, Security, measurable goals, testable acceptance.
12. Add A/B design from `ABResearch`: identity-cluster parent, time-block allocation/queue, paired simulations.
