# Pool simplification

Status: approved direction from the operator on 2026-12-12.

## Intent

Turn Glyph Pool into one record-focused mining pipeline:

- a miner points a rig at a rig id and mines;
- the miner submits only candidates that can beat the parent;
- the pool verifies only candidates that can matter, submits them, and records the on-chain result;
- the operator sees qualified identities, records, gaps, revenue and payouts, not vanity share counters;
- one scheduler, one record authority, one queue, no dead engine.

The target metric is **new best per identity**, not accepted shares.

## Evidence

- Production last hour: 6 accepted provider submissions, 902 locally rejected shares.
- The miner gate had a `ParentNotBeaten` rejection that was never returned.
- 30,218 jobs and 9,307 shares in 24h; 5,432 accepted submissions; records around 2/hour.
- The ported `engine`/`qubic` runtime is disabled (`GLYPH_ENGINE_NEURON_PARENTS=0`,
  `GLYPH_ENGINE_DESCENT=0`) and its seven tables are empty.
- The uncommitted v2 allocator/claims/roles design is not deployed and has failing focused tests.

## Target architecture

One process, one scheduler, one durable state machine:

1. Provider snapshot gives context, assignments, anchor and task data.
2. Scheduler leases one identity per lane and issues one job per lane, with a 10 minute TTL and a
   successor issued only when the current job is close to its deadline.
3. Miner scores locally. A candidate that does not strictly beat its parent is dropped before the
   network call.
4. Pool verifies a submitted candidate once. A candidate that cannot beat the identity record is
   rejected without a provider submission.
5. Provider accepted and on-chain committed solutions update the identity record and the record
   event log.
6. Dashboard reads records, qualified identities, gaps, revenue and payouts.

No parallel engine. No process-local correctness. No dead tables.

## Slices

### Slice A: miner parent gate

- Both `evaluate_candidate` implementations compare child `(shift,error)` with the parent re-rated
  on the same task.
- Reject `shift < parent_shift`, or equal shift and `score >= parent_error`.
- Tests cover worse shift, equal shift worse error, equal shift better error, better shift.
- Done in the working tree; not deployed.

### Slice B: remove the ported engine

- Delete `src/engine`, `src/qubic`, `engine_*` schema tables and exports.
- Remove the engine hook from `ProviderJobSource`, `jobs/runtime`, `runtime/mining`, `operator`.
- Remove `GLYPH_ENGINE_*` flags and engine docs.
- Keep provider-backed behavior unchanged.
- Acceptance: typecheck, focused jobs/runtime tests, no `engine_*` table references.

### Slice C: record authority

- Add `identity_records` (one current record per identity/epoch) and `identity_record_events`
  (append-only record history).
- Seed the current record from the provider tree's best node when a tree is scanned.
- Submission gate: reject a candidate that does not strictly beat the current record.
- On provider acceptance with an on-chain receipt, update the record and append one event.
- Admin/public read model: records/hour, record gap, qualified identities.
- Acceptance: migration applies to a fresh database; record gate tests; on-chain update is
  idempotent; no record is written from an uncommitted verdict.

### Slice D: job lifecycle

- Default job TTL 10 minutes; successor lead 60 seconds.
- Reuse a durable job until its deadline; no job churn per share.
- Acceptance: TTL tests; a lane receives one job per TTL window, not one per share.

### Slice E: share payload parent proof

- Add optional `parentError` and `parentShift` to the GPP/1 share payload.
- Miner sends the re-rated parent tuple.
- Gateway may reject a candidate whose claimed tuple cannot beat the parent, without scoring.
- The pool still re-scores every candidate it accepts; the claim is only an early filter.
- Acceptance: protocol schemas/fixtures; miner tests; gateway admission tests.

### Slice F: operator truth

- Dashboard/ops reads records and qualified identities, not accepted-share counts.
- Show records/hour, record gap, best per identity, current epoch, revenue and payout status.
- Remove redundant share counters from the primary view.

### Slice G: payouts

- Separate design after Slice C. Epoch+1 accounting, 6% treasury fee, weighted record
  contributions, payout request and external transfer reference.
- No payout is marked paid without an external reference.

## Non-goals

- Do not rewrite the scorer or miner search algorithm in this pass.
- Do not add a second scheduler or another job engine.
- Do not trust miner-reported scores for credit; only for early filtering.
- Do not submit a candidate that cannot beat the current identity record.

## Verification

- Pool typecheck and focused tests.
- Miner `cargo test`, clippy and fmt.
- Protocol schema validation and fixtures.
- A local end-to-end run with the pool, scorer and one CPU miner.
- Production migration and a 30 minute monitor after deployment.
