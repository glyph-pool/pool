# Pool Engine v2

* **Author:** Glyph Pool
* **Date:** 2026-12-12
* **Status:** Draft for EGM review

## The Problem

The pool has three independent failure modes:

1. **Identity assignment is too narrow.** Production ran a 20-identity cohort at 100% share, then a 256-identity cohort with pinned identity preemption. Most of the 180 eligible assignments never received work.
2. **The parent scheduler is not a durable ratchet.** Parent claims are serialized only in process memory, the record tip is capped by a per-process child counter, and the engine selector and provider selector implement different policies.
3. **Share execution is unbounded.** The Redis queue is durable, but the gateway admits every floor-valid share. The 6-vCPU AVX2 scorer cannot absorb the rate; deadline failures are retried, so the queue grows and accepted/record flow stalls.

Accepted shares are not records. A provider record is a `(shift, error, tick)` tuple: higher shift wins; at equal shift, lower error wins. The pool currently stores `min(score)` as “best”, which is not the same quantity.

## Overview

Pool Engine v2 separates three planes:

- **Identity allocator:** chooses which identities get lanes, balancing explore, descend, and ratchet.
- **Parent scheduler:** chooses a parent and child budget per identity, with durable atomic claims.
- **Share execution:** admits, deduplicates, scores, submits, and accounts for shares with bounded queues and explicit failure classes.

The first implementation can remain a single Bun process, but the state boundaries must be correct for a later split into scheduler, gateway, workers, and scorer replicas.

## Goals

- Every eligible identity receives work over time.
- Explore and descend are both active; neither is a fixed lane split.
- A record tip can issue multiple children without a 1-vs-1000 cap hack.
- Parent claims and child budgets are durable and atomic across processes.
- Share queue admission is bounded and deadline failures are not retried forever.
- Accepted shares and new-best records are measured separately.
- A/B policies and deterministic simulations drive changes.

## Non-Goals

- Changing provider consensus or submission semantics.
- Trusting miner-reported scores for credit.
- Running the AVX2 scorer on Cloudflare Workers.
- On-chain payout changes.

## Current Evidence

- 55 prediction identities are all live/shouldMine and all present in the 180 assignments. The `candidate / not in list / next epoch out` table is provider status, not the pool eligibility gate.
- The pool eligibility gate is only `live && shouldMineFor && identity length 60 && key decodes`.
- Leases are `(identity, epoch, rig, lane)`, so every lane can share every identity. There is no lane-per-identity cap.
- Parent selection uses highest shift, then lowest score. `headroom` is computed and ignored.
- The record tip reached `issuedChildren=202`; the cap had to be raised to 1000 for it to remain eligible.
- Production queue reached ~1,700 ready tasks; scorer deadline errors were retried and amplified the backlog.
- The submission gate rejects non-improving children, which is correct for records but hides accepted-share throughput.
- No deterministic simulation harness exists; tests require Postgres and a live HTTP fixture.

## Architecture

### Process and role model

```
             ┌─────────────────────┐
             │  scheduler (leader) │
             │  provider poll/SSE  │
             │  identity allocator │
             │  parent scheduler   │
             └─────────┬───────────┘
                       │ Postgres durable state
             ┌─────────┴───────────┐
             │ Postgres + Redis    │
             └─────────┬───────────┘
      ┌────────────────┼─────────────────┐
      │                │                 │
┌─────┴─────┐    ┌─────┴─────┐    ┌──────┴──────┐
│ gateways  │    │ share      │    │ submission  │
│ WS/HTTP   │    │ workers    │    │ worker      │
└───────────┘    └─────┬─────┘    └─────────────┘
                       │
                ┌──────┴──────┐
                │ scorer pool │
                │ AVX2/AVX512 │
                └─────────────┘
```

Single-process deployment is allowed for v2.0, but the scheduler and worker boundaries must not rely on process-local locks for correctness.

### Durable data

New tables:

- `engine_identities`: identity, epoch, eligible, tree_nodes, best_shift, best_error, best_tick, record_gap, last_job_at, last_record_at, yield_ewma, policy_arm.
- `provider_tree_nodes`: identity, epoch, self_tick, self_index, parent_tick, parent_index, score, shift, depth, child_count, anchor_tick, observed_at.
- `parent_claims`: identity, epoch, parent_tick, parent_index, lane, job_id, state (`outstanding|accepted|rejected|expired`), claimed_at, expires_at.
- `share_attempts`: share_id, job_id, identity, lane, admission_class, claimed_score/shift, score_result, queue_latency_ms, scorer_ms, outcome.
- `identity_records`: identity, epoch, shift, error, tick, source (`provider|pool`), observed_at.
- `policy_arms`: identity/lane, arm, scheduler_version, parent_policy, queue_policy.

Existing `provider_identity_leases` remains the lane lease, but add `lanes_per_identity` accounting and a durable cap.

### Identity allocator

Eligible identities:

- all current assignments with `live && shouldMineFor` and valid key;
- prediction candidates only after a provider acceptance test proves they are minable;
- identities with tree nodes are preferred over empty trees;
- empty unpinned identities get no root job.

Per identity state:

- record tuple `(best_shift, best_error, best_tick)`;
- tree size and frontier age;
- last accepted share and record time;
- outstanding parent claims;
- yield EWMA;
- policy arm.

Intents:

- **descend:** identities closest to the target, ordered by error ascending then shift descending;
- **explore:** unscored identities, large-tree identities, and identities with no recent work, least-used first;
- **ratchet:** record tips with remaining child budget, highest shift then lowest error.

Scheduling uses deficit round-robin/WFQ across identities, not a static lane index. `cohortSize` is derived from active lanes and identity count; there is no fixed 20. A per-identity lane cap prevents one tree from consuming every lane.

Pinned identity:

- allowed, but only for a bounded number of lanes;
- no longer first choice for every lane.

### Parent scheduler

Parent eligibility:

- tree node within epoch, anchor, shift limit, depth, and anchor-age window;
- effective child count below the durable budget;
- no re-root when the tree is non-empty.

Ranking:

- record tip: highest shift, then lowest error;
- descend: highest shift with headroom, then lowest error;
- explore: decoupled/free-neuron candidates first, then rank.

Child budget:

- outstanding claims per parent (e.g. 4);
- lifetime claims per parent (e.g. 64);
- separate budgets for record tip, descend, and explore;
- claims expire and are reconciled from provider tree `childCount`.

Parent claims are acquired atomically in Postgres with `INSERT ... ON CONFLICT` or an advisory transaction lock. The in-process `#identityLocks` becomes an optimization, not the correctness boundary.

### Job lifecycle

- One active job per lane, one successor.
- Job TTL and rotation lead remain, but successor issuance is driven by the scheduler.
- Job cache is durable; no process-local cache as the source of truth.
- Stale anchors and cancelled jobs fail closed.
- Share queue admission validates job ownership and epoch phase before enqueue.

### Share execution

Admission:

- enforce `maxInflightShares` per session;
- deduplicate by `(job_id, solution_hash)` before enqueue, including in-flight attempts;
- classify admission: `record`, `explore`, `audit`;
- reject or delay when queue latency exceeds budget.

Queue:

- Redis list/stream with atomic Lua `ack`, `requeue`, `dead-letter`;
- separate blocking connections per consumer;
- exponential backoff with `notBefore`;
- deadline/timeout is a classified outcome, not a retry loop;
- permanent input errors dead-letter immediately.

Worker concurrency:

- set to scorer worker capacity, not a fixed 8;
- scorer deadline shorter than transport timeout;
- expose queue latency, processing time, retry class.

### Submission and records

- Persist provider receipt `onchain` tick/index/depth/committed time.
- Store provider record tuple, not just `provider_score`.
- Submission only for shares that can improve the identity record.
- Reconcile provider accepted-but-uncommitted with onchain receipt.
- Emit metrics: accepted shares/min, record attempts/min, records/hour, record gap, stale/rejected classes.

### Scorer capacity

- AVX2 6-vCPU is the current ceiling.
- v2 targets an AVX-512 host (VBMI/GFNI) or a GPU scorer service for scale.
- Scorer is stateless; pool points `SCORER_URL` at a remote service.
- Cloudflare Workers remain API/edge only; they cannot run the scorer.

### A/B and simulation

- Label every job/share with scheduler version, identity arm, parent arm, queue arm.
- Metrics per arm: accepted shares/min, records/hour, best delta, queue latency, scorer time, stale rate.
- Paired counterfactual simulation: clone the same world and run two policies against identical provider trees, anchors, and share streams.
- Simulation world: virtual clock, deterministic IDs/RNG, provider fake, in-memory or PGlite stores, lane drivers, accepted-share reducer that appends tree nodes and updates records.
- Invariants: no parent over budget, no duplicate solution, no job after epoch close, no lane without a lease, no record without onchain receipt.

## Alternatives Considered

- **Keep static cohort split.** Rejected: fixed lane index and cohort size cannot adapt to 180 identities and changing tree sizes.
- **One identity per lane.** Rejected: too few productive trees and idle GPUs.
- **Root-bootstrap every empty identity.** Rejected by live evidence: near-zero accepted shares.
- **All shares, no admission.** Rejected: scorer saturation and retry storms.
- **Only record candidates.** Rejected: loses accepted-share throughput and exploration.
- **Cloudflare Workers for scorer.** Rejected: CPU-bound AVX2/AVX512 workload does not fit Workers limits.
- **Process-local parent locks.** Rejected: cannot survive multiple gateways/workers or scheduler restart.

## Detailed Implementation Plan

### Phase 0: Instrumentation and simulation

Files:

- `pool/src/observability/metrics.ts`: add per-identity record tuple, queue class, admission, parent-claim, and policy-arm gauges/counters.
- `pool/src/jobs/schema.ts`, `pool/drizzle/0021_pool_engine_v2.sql`: add engine identity, tree node, parent claim, record, policy arm, and share attempt tables.
- `pool/test/simulation/world.ts`, `provider.ts`, `reducer.ts`, `lanes.ts`: virtual-time world and provider fake.
- `pool/test/simulation/invariants.ts`: parent budget, duplicate, epoch, lease, record invariants.
- `pool/scripts/simulate-policy.ts`: paired A/B runner.

### Phase 1: Identity allocator

Files:

- `pool/src/jobs/strategy.ts`: replace static cohort/explore with WFQ intents and dynamic cohort.
- `pool/src/jobs/policy.ts`: identity comparator, record tuple comparator, arm assignment.
- `pool/src/jobs/provider-source.ts`: remove fixed 20/pin-first behavior; derive intent per request; add per-identity lane cap.
- `pool/src/jobs/leases.ts`: enforce lane cap and durable identity accounting.
- `pool/src/jobs/schema.ts`: lease cap fields.
- Tests: `pool/src/jobs/strategy.test.ts`, `pool/test/jobs/leases.test.ts`, `pool/test/jobs/provider-source.test.ts`.

### Phase 2: Durable parent claims and ratchet

Files:

- `pool/src/jobs/parent-claims.ts`: atomic claim/release/reconcile API.
- `pool/src/jobs/provider-source.ts`: use claims for record tip, descend, explore; two-tier budgets; anchor-age gate.
- `pool/src/engine/neuron-source.ts`: share the same eligibility/claim contract.
- `pool/src/engine/descent.ts`: remove re-root fallback for non-empty trees.
- `pool/drizzle/0022_parent_claims.sql`.
- Tests: parent claim races, budget exhaustion, record tip, multi-lane.

### Phase 3: Share queue and scorer

Files:

- `pool/src/mining/share-queue.ts`: Lua atomic ack/requeue/dead-letter; backoff; queue classes; latency budget.
- `pool/src/mining/share-worker.ts`: classify deadline/input/transport; no retry for permanent errors; worker concurrency from config.
- `pool/src/mining/gateway.ts`: enforce maxInflight; dedup before enqueue; epoch-phase check; admission class.
- `pool/src/runtime/mining.ts`: scorer capacity config; queue concurrency.
- `pool/src/config.ts`, `.env.example`.
- Tests: queue atomicity, deadline classification, duplicate retransmit, backpressure.

### Phase 4: Submission and record accounting

Files:

- `pool/src/jobs/submission-worker.ts`: persist onchain receipt; record tuple; record gate; retry classes.
- `pool/src/jobs/schema.ts`: onchain fields.
- `pool/src/mining/admin.ts`, `pool/src/runtime/operator.ts`, `web/src/components/features/ops`: records/hour, accepted/min, queue latency.
- Tests: onchain finalization, record gate, stale receipt.

### Phase 5: Scale split

Files:

- `pool/src/server.ts`, `pool/src/runtime/mining.ts`: role selection (`scheduler|gateway|worker`).
- `pool/src/jobs/leader.ts`: advisory-lock leader election.
- `pool/src/mining/resume.ts`: Redis-backed resume tokens.
- `pool/src/mining/gateway.ts`: remove scheduler duties from gateway role.
- `infra/compose.yaml`, `infra/compose.scale.yaml`, `infra/docs/DEPLOY.md`, `infra/docs/VPS.md`.
- Tests: two gateways, one scheduler, worker restart, queue recovery.

### Documentation

- `pool/docs/JOBS.md`: correct lease sharing, parent policy, root rules.
- `pool/docs/DATA_MODEL.md`: lane leases, parent claims, records.
- `pool/docs/PROVIDER.md`: record tuple, onchain, candidate semantics.
- `pool/docs/SCORING.md`: record gate, deadline classes.
- `pool/docs/ARCHITECTURE.md`: role split, queue, scorer.
- `pool/docs/OPERATIONS.md`: runbooks, capacity, A/B.
- `infra/docs/DEPLOY.md`, `infra/docs/VPS.md`: scale topology.
- `protocol/spec/04-jobs-shares.md`: parent/record/queue semantics if protocol changes.

### Acceptance

- Simulation invariants pass for 100+ lanes, 200 identities, burst/failure scenarios.
- A/B report shows policy metrics by arm.
- Production queue latency bounded; no deadline retry storm.
- At least one new record per selected identity window under simulation.
- Every parent claim and share is durable and reproducible.
- Docs match code.

## Review Resolutions

The first draft failed Stage 7/9 review. These decisions replace ambiguous text above.

### Authority Matrix

| Concept | Authority | Writers | Readers |
|---|---|---|---|
| Provider eligibility | `provider_assignments` | provider source refresh | allocator, admin |
| Lane lease | `provider_identity_leases` `(identity,epoch,rig_id,lane)` | job source | job source, operator |
| Identity mining state | new `mining_identity_state` `(identity,epoch)` | scheduler only | allocator, operator |
| Tree frontier | existing `provider_parent_states` extended | scheduler | parent selector |
| Identity record | new `identity_records` `(identity,epoch,shift,error,tick)` | submission worker on onchain receipt | allocator, submission, operator |
| Parent claim | new `parent_claims` | scheduler claim transaction | parent selector, reconciler |
| Policy arm | `provider_job_identities` columns | scheduler at job creation | A/B reports |
| Share outcome | existing `shares` + `verdicts` | share worker, submission worker | admin, ledger |

Do not create `engine_identities`, `provider_tree_nodes`, `share_attempts`, or `policy_arms`. The existing `engine_identities` remains the engine bridge allowlist.

### Exact Predicates

**Provider acceptance predicate**

```text
child.shift > parent.shift
or (child.shift == parent.shift and child.error < parent.error)
```

against the parent re-rated on the child task. This gates provider submission and credit.

**Record predicate**

```text
child.shift > record.shift
or (child.shift == record.shift and child.error < record.error)
```

`tick` is provenance, not an ordering key. Equal `(shift,error)` is not a record. The submission worker submits every provider-acceptance candidate; the record gate only sets `record_candidate=true` and controls ratchet priority.

### Bounded Root Bootstrap

- Empty unpinned identities get at most **one root job per epoch**, admitted as `explore`.
- Global root budget: **1 per 60 seconds**, maximum **8 outstanding root jobs**.
- A root job is cancelled if no accepted child arrives before its deadline.
- If provider root acceptance remains zero for an epoch, root budget drops to zero for the next epoch.

This makes the explore goal reachable without repeating the zero-yield root flood.

### Parent Claim Transaction

Use one advisory transaction lock keyed by `hash(identity, epoch)`; inside it:

```sql
select count(*) from parent_claims
where identity=$1 and epoch=$2 and parent_tick=$3 and parent_index=$4
  and state='outstanding' and expires_at > now();
-- if count >= outstanding_cap, return no_claim
insert into parent_claims (claim_id, identity, epoch, parent_tick, parent_index, rig_id, lane, job_id, state, expires_at)
values (...);
```

Unique constraint: `(identity, epoch, parent_tick, parent_index, claim_id)`.
State machine: `outstanding -> accepted | rejected | expired`.
Expiry: `min(job.deadline + 5s, now + 120s)`.
Reconcile outstanding claims against provider `childCount` and accepted/rejected receipts.

### Numeric Defaults

```text
lanes_per_identity                 4
parent outstanding cap             4
parent lifetime cap                64
record-tip outstanding cap         4
descend outstanding cap            2
explore outstanding cap            1
max tree pages                     32
max parent attempts                8
parent anchor age                  freshnessWindowTicks
job TTL                            120s
successor lead                     15s
lease TTL                          60s
identity job spacing               5s
share queue admission latency p95  30s
share queue hard max depth         2000
scorer worker count                scorer_workers
queue worker count                 scorer_workers
scorer deadline                    30s
scorer transport timeout           45s
retry attempts for deadline        0
retry attempts for transport       3 with backoff
```

### A/B Design

| Plane | Unit | Design | Primary metric |
|---|---|---|---|
| Parent | identity | identity-cluster randomization, fixed arm | provider records/hour |
| Allocation | rig | switchback by 15-minute block | accepted shares/job-hour |
| Queue | worker pool | switchback by 15-minute block | p95 queue wait; accepted/min non-inferior |

Labels: `experiment_id`, `arm`, `assignment_hash`, `scheduler_version`, `parent_policy`, `queue_policy` on every job/share. Never split allocation by lane. Never compare arms across different epochs without a paired simulation.

### Simulation Acceptance

- 200 identities, 100 lanes, 6 anchors, 3 epochs.
- Scorer latency 7s AVX2 and 0.4s AVX-512.
- Faults: scorer timeout, Redis restart, Postgres claim conflict, provider receipt delay, epoch rollover.
- Invariants: no parent over budget, no duplicate solution, no closed-epoch job, no lane without lease, no record without onchain, every claim terminal.
- Paired counterfactual runs with identical trees/anchors/share streams.

### Risks and Mitigations

| Risk | Detection | Mitigation |
|---|---|---|
| Claim over-issuance | claim count vs provider childCount | advisory lock + unique claim id |
| Redis loss | queue depth/worker errors | durable processing list, recovery, fail closed |
| Scorer outage | deadline/transport rate | no deadline retries; admission shed; alert |
| Postgres contention | claim latency | one advisory lock per identity, batch reconcile |
| Scheduler split-brain | lease/leader row | Postgres advisory leader lock |
| Remote scorer auth | TLS/auth failure | mTLS or private network, no public scorer |
| Miner spoofed claims | mismatch rate | claims only prefilter; exact re-score |
| Epoch rollover | epoch mismatch | cancel jobs, reject shares, reset frontier |
| Migration divergence | row counts/hashes | dual-write window, backfill script, rollback flag |

### Phase Order (Corrected)

1. Durable schema: `mining_identity_state`, `identity_records`, `parent_claims`; extend `provider_parent_states`.
2. Parent claims + record tuple + two predicates, behind feature flag.
3. Identity allocator WFQ and bounded root bootstrap.
4. Queue atomic ack/requeue/dead-letter and admission; drain/version old queue.
5. Submission onchain persistence and record metrics.
6. Role split and leader election.
7. Documentation and A/B rollout.

### Measurable Acceptance

- p95 queue wait ≤ 30s; p99 ≤ 90s at 1,700 task arrival.
- Zero deadline retries; each deadline task is a classified outcome.
- Every eligible tree identity receives at least one job per 15 minutes.
- At least 20% of lanes in explore intent per hour.
- Records/hour measured separately from accepted shares/min.
- Simulation invariants pass at 200 identities/100 lanes.
- Docs examples and DDL validated in CI.
