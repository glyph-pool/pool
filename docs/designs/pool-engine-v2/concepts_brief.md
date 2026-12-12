# Pool Engine v2

* **Author:** Glyph Pool
* **Date:** 2026-12-12

## Overview

The pool currently leases provider identities, builds parent jobs, scores shares, submits solutions, and accounts for records. Production shows three separate problems: identities with large trees are not assigned work, the job source alternates between over-narrow cohorts and unbounded queues, and accepted shares do not reliably become new-best records. The engine must be redesigned as three explicit planes: identity allocation (explore + descend), parent/job scheduling (ratchet + record tip), and share execution (durable queue + scorer capacity + submission).

## Current Evidence

- Identity eligibility only accepts `live && shouldMineFor` assignments. Provider `candidate`, `Slot=not in list`, `Next epoch=out` identities are excluded even when they have large trees.
- Production previously ran `cohortSize=20`, `cohortShare=100`; most of 180 assignments never received a job.
- Root bootstrap for unpinned identities produced zero accepted shares in the observed window; only pinned roots were allowed.
- Lane-scoped leases allow several lanes to share one identity tree, but parent issuance and `issuedChildren` are only serialized in-process.
- The record tip can be capped by `issuedChildren`; it required raising the cap to 1000 to remain eligible.
- The Redis share queue is durable, but at ~1,700 ready tasks the 6-vCPU AVX2 scorer hit deadline failures. Queue workers retried them, growing the queue.
- Pool accepted shares are not records. The provider record is a new best for the identity. The submission gate rejects non-improving children, which is correct for records but hides accepted-share throughput.
- Current production can hold ~76 lane leases over ~24-47 identities, so identity assignment is not one-to-one.

## Goals vs. Non-Goals

**In-scope goals**

- Assign work to all eligible identities, not a fixed small cohort.
- Explore unscored/high-tree identities while descending the best identities.
- Maintain a record-tip ratchet with bounded, fair child issuance.
- Keep share scoring durable and bounded under burst load.
- Measure accepted shares, provider records, queue latency, and per-identity progress separately.
- A/B test identity, parent, and queue policies with deterministic simulations.

**Out-of-scope non-goals**

- Changing provider consensus or protocol semantics.
- Trusting miner-reported scores for credit.
- Running the AVX2 scorer on Cloudflare Workers.
- On-chain payout changes.

## Alternatives Weighed

- **Keep one identity per lane.** Rejected: too few productive identities; idle GPUs.
- **Root-bootstrap every empty identity.** Rejected by live evidence: near-zero accepted shares and wasted lanes.
- **Single global queue for all shares.** Rejected: scorer saturation and retry storms; needs admission and prioritization.
- **Use only record candidates.** Rejected as the sole path: loses accepted-share throughput and hides exploration.
- **Use only all floor shares.** Rejected: queue overload and no record focus.

## Proposed Architecture

### A. Identity Allocator

A weighted fair scheduler over eligible identities with two intents:

- **Explore:** identities with no score or large tree headroom; least-used first.
- **Descend:** identities closest to the target, ordered by best score ascending.

Each identity has a weight based on tree size, record gap, recent yield, and freshness. Lanes request work; the allocator returns an identity plus a lease. Several lanes may share an identity, but a per-identity scheduler controls parent issuance.

### B. Parent/Job Scheduler

Per identity:

- select the record tip: highest shift, then lowest score;
- allow multiple children from the tip with a bounded budget and fair rotation;
- do not re-root a non-empty tree;
- serialize parent claims atomically in Postgres, not only in process memory;
- record every issued parent/child for replay and A/B metrics.

### C. Share Execution

- durable Redis queue;
- admission classes: record-eligible, exploration, audit sample;
- scorer workers matched to CPU capacity;
- deadline/retry classification: deadline is not retried indefinitely;
- submission worker consumes only record-eligible accepted shares;
- metrics separate pool-accepted shares from provider records.

## Key Decisions for Draft

1. Eligible seed source includes current assignments and, if provider accepts them, prediction candidates.
2. Explore/descend split is dynamic, not a fixed 20-identity cohort.
3. Parent claims become durable and atomic.
4. Queue admission is classed; deadline failures are dead-lettered or downgraded, not retried forever.
5. A/B assignments are per identity/lane and measured by accepted shares and records per hour.

## Open Questions

- Does the provider accept submissions for `candidate/not in list` identities? This must be tested before adding them as seeds.
- What is the correct child budget for a record tip before it becomes unproductive?
- Which scorer capacity (AVX-512 host vs GPU) is the best cost per record?
