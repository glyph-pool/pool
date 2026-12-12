# Stage 5 Zoom-Out Review

## Verdict

Context sufficiency passes. Root-problem focus is partial. Simplicity/leverage fails. Scale to 200+ lanes is not demonstrated.

## Blockers

1. Parallel durable model duplicates live tables and collides by name.
   - Proposed `engine_identities` collides with the live `engine_identities` table in `pool/src/engine/schema.ts`.
   - `provider_tree_nodes` duplicates `provider_parent_states`.
   - `identity_records` duplicates the provider tree tip and `shares` score/shift.
   - `policy_arms` duplicates `provider_job_identities.allocation_policy/parent_policy`.
   - `share_attempts` overlaps `shares`, `verdicts`, and `provider_submissions`.
   - Resolution: one authority per concept; extend or retire existing tables.

2. Submission predicate contradicts accepted-share goals.
   - Provider acceptance requires beating the parent re-rated on the child task.
   - A record requires beating the identity record tip.
   - A share can be accepted without being a record.
   - Resolution: define both predicates and submit all parent-beating shares for credit; use record eligibility only for ratchet priority.

3. No risks, migration, rollout, or rollback.

4. Two lane allocators remain unreconciled.

## Inventive Finding

A scorer capacity broker must own the scarce resource. Issuing jobs without scorer credits creates unbounded work. Separate the credit path from the discovery path, or explicitly state that exact scoring is required for both.

## Required Changes

- Rename new tables and define extend/retire for every existing table.
- Split provider acceptance and record predicates.
- Add risk/security/migration/rollback sections.
- Add scorer capacity broker or explicit admission budget.
