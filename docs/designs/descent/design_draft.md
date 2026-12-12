# Pool-side descent worker

## Goal

Make progress on Qubic identities without waiting for random miner walks. The
worker ports the working parts of the reference `pool-engine` into the pool:
ANN shape, decoupling cuts, readout probes, exact replay, crafting, and provider
submission.

## Why

The provider accepts any solution below the pool threshold, but only a new best
per identity is progress. Random walk mining stalls because most networks are
coupled: changes that move the output also move the emit ticks. Decoupling and
crafted rewires are the reference's answer.

## Data flow

1. Read provider context, anchor and task data.
2. Pick one live identity with a known tree node (not the virtual root).
3. Fetch the parent ANN and compute `control`, `output`, `core`, `readers`,
   `cone`, `coupled`, `free` locally from the 34-byte-per-neuron layout.
4. If coupled: probe each reader slot and keep improving cuts whose target is
   already in the core. If decoupled: probe the readout cone and keep improving
   single rewires.
5. Craft a nonce whose walk carries the design, replay it through the exact
   scorer, and require it to strictly beat the parent and the current record.
6. Submit through the provider API, persist the attempt, poll the receipt, and
   advance `identity_records` only when the receipt has an on-chain commit.

## Safety

- Every submitted score is replayed by the scorer. No claimed score is inferred.
- One in-flight submission per identity; a unique `(identity, epoch, design_hash)`
  attempt row prevents duplicate work.
- The record gate rejects anything that cannot strictly beat the known record.
- The worker never uses the virtual root; root search remains a miner job.

## Limits

- One design per run, one identity per interval. The scorer service is the
  bottleneck; this is deliberately sequential.
- A single cut or readout move per attempt. Multi-step plans can be added after
  the single-step path proves accepted and on chain.
- Coupled compensation pairs are not in the first slice.

## Acceptance

- Unit tests cover ANN shape, task construction, nonce encoding, design
  selection, and the record gate.
- A mocked provider/scorer test proves: non-record is not submitted; accepted
  receipt updates the record; duplicate receipt is idempotent.
- Live check on one identity: provider verdict `scored`, on-chain commit, and
  `identity_records` advances.
