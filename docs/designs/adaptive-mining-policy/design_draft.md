# Adaptive mining policy

## Goal

With one 7-GPU rig, 180 provider identities and an epoch deadline, maximize the
number of identities whose best accepted score is below 3800 without reducing
share validity. Today only 28 identities have ever been leased and 15 have
accepted shares; the same high-BC identities and the same low-score parents are
reused until their child caps are exhausted.

## Constraints

- A solution must strictly beat its provider parent and stay within the pool
  and network thresholds.
- Only one lane may hold an identity lease at a time; a job is immutable for its
  TTL.
- The provider tree is authoritative. A policy may choose among valid parents,
  never repair or fabricate one.
- Accounting uses provider-final accepted shares; the A/B experiment must not
  create a second submission path.

## Policies

### Allocation: coverage

Order valid identity candidates by job count in the epoch, then qualified,
effective BC score and identity. Keep a lane on its current identity until its
job deadline and a small lineage quota, then move to the least-used identity.
This spreads work across all 180 assignments while retaining several
generations per lineage.

### Parent: best vs easy

- `best`: highest shift, then lowest score (current consensus ranking).
- `easy`: highest score still within the shift limit (a parent closer to the
  pool threshold), then highest shift. Child acceptance is easier; descent per
  share is smaller.

## A/B experiment

`GLYPH_POLICY_AB=split` assigns even lanes `best` and odd lanes `easy`.
Allocation is coverage on every lane so the experiment changes one variable.
Each job records `allocation_policy` and `parent_policy`; reports aggregate by
policy and lane. Guards: all accepted shares still go through the existing
submission worker; a policy can only affect job selection. Rollback is the env
flag, no schema rollback.

## Metrics

- accepted shares per policy/lane
- distinct identities with accepted shares
- identities below 3800
- median and mean child-vs-parent score improvement
- candidate acceptance / rejection by policy

## Implementation

1. Add pure policy ordering and lane split.
2. Persist policy labels on `provider_job_identities`.
3. Add coverage usage map loaded from durable job mappings.
4. Pass real lane and parent policy into `EngineJobRequest`; `NeuronJobSource`
   orders candidates by policy.
5. Add `scripts/policy-report.ts`.
6. Unit tests for ordering, lineage cap, A/B split; integration test for
   persisted labels.
