# Payouts, ledger and settlement

Status: implemented in `src/ledger` for accounting modes, confirmed-share credits, external revenue
settlement, deterministic distribution and withdrawal requests. There is no automated transfer: the
Qubic provider API exposes no earnings, transfer or withdrawal endpoint. All amounts are integers in
queue units (`QU`); floating point is never used.

## 1. Custody boundary

The provider is an identity/hosting/submission service, not a payment processor. It owns seeds,
hosting, solution validation, on-chain deposits/commits and computor revenue. The pool has no
provider withdrawal API and no custody of provider balances.

Consequences, enforced by the implementation:

- **Revenue is never inferred.** Neither a provider balance nor a balance delta is revenue. Balance
  deltas mix 1,000,000 QU solution deposits, refunds, top-ups and withdrawals. Revenue exists only
  after an operator imports an out-of-band settlement statement with a source and reference.
- `GET /v1/ant/balance/{identity}` is a spectrum/deposit balance, not an earnings statement. The
  ledger records an external claim (`asset:provider-receivable`) only for imported statement amounts.
- A payout marked `paid` records an external transfer reference supplied by an operator. The pool
  cannot call a provider transfer endpoint, so it never invents a transaction hash and cannot mark a
  payout paid without a reference.
- The signer/KMS that performs the actual transfer is outside this service. This repository stores
  the request, the two-party state transitions and the external reference; it never holds a payout
  private key.

## 2. Chart of accounts and postings

Every amount is a non-negative integer stored as `numeric(38,0)` (weights as `numeric(78,0)`) and
handled as `bigint` in code. Balances are derived from entries, never stored in a mutable column.

| Account | Normal side | Meaning |
| --- | --- | --- |
| `asset:provider-receivable` | debit | Externally settled revenue claim; extinguished by confirmed payouts |
| `income:epoch:<revenueEpoch>` | credit | Imported revenue recognized for one revenue epoch |
| `income:fee` | credit | Pool fee withheld from revenue |
| `liability:miner:<userId>:payable` | credit | Distributed, withdrawable miner balance |
| `liability:payout:<payoutId>` | credit | Funds reserved for one withdrawal request |
| `equity:treasury` | credit | Unallocated revenue (no eligible weight/unmapped identity) |

Posting flows:

1. **Revenue recognition** (`kind = revenue`): debit `asset:provider-receivable`, credit
   `income:epoch:<e>` by the imported statement amount. One transaction per imported line.
2. **Distribution** (`kind = distribution`): debit `income:epoch:<e>` by total imported gross; credit
   each miner's payable, `income:fee` and `equity:treasury`. Credits equal the gross exactly.
3. **Payout reserve** (`kind = payout_reserve`): debit the miner payable, credit
   `liability:payout:<id>`.
4. **Payout release** (`kind = payout_release`): exact reverse of the reserve on cancellation.
5. **Payout paid** (`kind = payout_paid`): debit `liability:payout:<id>`, credit
   `asset:provider-receivable`, after an external transfer reference is recorded.

Every transaction is written through `postTransaction`/`postTransactionTx`:

- at least two lines; exactly one positive side per line; `Σ debit = Σ credit > 0`;
- integer-only amounts, one currency (`QU`);
- a unique `idempotency_key` plus a canonical request hash: the same key and request returns the
  stored transaction, the same key with different content is a conflict;
- append-only: corrections are new `adjustment`/`reversal` transactions referencing the original,
  never updates or deletes of entries;
- a liability may not go negative and an asset may not go negative in its normal direction. A payout
  therefore cannot exceed the miner's payable, and marking paid cannot exceed recognized revenue.
  Per-account advisory locks make this guard correct under concurrent postings.

`ledgerIntegrity()` independently re-checks every transaction's stored total against both sides of
its entries; `GET /v1/admin/accounting/integrity` exposes it.

## 3. Accounting modes

`account_modes` stores one row per subject (`user` or `rig`) with mode `solo` or `pplns`. A rig row
overrides the owning user's row; absent rows default to `pplns`. The mode is snapshotted on each
share credit, so later mode changes do not rewrite history.

**Solo.** Revenue is per provider identity. The operator must create an explicit
`identity_bindings` row (`identity -> userId`, optional rig) and set the bound subject to `solo`. A
solo identity's imported revenue is paid to that subject only. An unbound identity has no solo owner;
its revenue joins the PPLNS pool instead. Solo binding is never inferred from provider assignments or
leases.

**PPLNS.** Revenue is pooled across confirmed work for the epoch and split by frozen weights.
`ledger_epoch_windows` stores `work_epoch`, `revenue_epoch`, `window_epochs` and the fee snapshot. The
revenue epoch must be later than the work epoch: revenue is paid one epoch after the work that
qualified the identity, so the mapping is explicit and never guessed. A window covers the last
`windowEpochs` work epochs ending at `work_epoch`.

## 4. Confirmed share credit

A `share_credits` row is the only way a share acquires a PPLNS weight. It exists only when all of the
following hold:

1. the share has a provider-final `accepted` verdict (`verdicts.stage = provider`, `status =
   accepted`, `final = true`);
2. the work epoch matches the requested epoch;
3. the caller supplies explicit evidence:
   - `evidence = 'onchain'`: every credited share carries `onchainTick` and `onchainIndex` proof; or
   - `evidence = 'epoch_close'`: an explicit reconciliation reference covering the epoch's final
     share set.

Pending, retracted, rejected and unresolved shares are not selectable. Provider acceptance without
an on-chain commit is provisional; the epoch-close path is an operator reconciliation, not an
inference. One `share_id` can be credited once (unique constraint), and the batch idempotency key plus
the confirmed share-set hash prevent replay with a changed set.

Weight is the published, versioned transform `bpp9000_progress_v2` (the bpp9000 score is an error
count, lower better):

```
quality       = max(poolThreshold - score + 1, 1)
shiftFactor   = 1 + 4 * shift
progress      = 1 + floor(max(parentScore - score, 0) / 64)
shiftProgress = 1 + 8 * max(shift - parentShift, 0)   // neutral when parentShift is unknown
depthFactor   = 1 + floor(parentDepth / 16)
weight        = quality * shiftFactor * progress * shiftProgress * depthFactor
```

The pool fee is 6% (`600` bps) and is recognized in the treasury. Revenue for work epoch `N`
settles in epoch `N + 1`; the current epoch is never distributable. The fee breakdown is stored in
`share_credits.weight_details`, and `weight` alone drives allocation.

It is integer-only and deterministic, strictly decreases with error and strictly increases with
shift. A perfect score gets the maximum weight; the error ceiling gets weight 1, never zero. The
provider-computed score is authoritative when present. Shift comes from the evidence when supplied,
otherwise from the persisted provider verdict/share row, otherwise 0; the fallback is conservative
and never over-rewards.

## 5. Revenue settlement import

`revenue_settlements` accepts either one `scope = 'epoch'` total or one row per identity
(`scope = 'identity'`) for the same revenue epoch. The two scopes cannot be mixed in one epoch. Each
row requires `amount > 0`, an external `source`, a `reference`, and is deduplicated by
`(revenueEpoch, identity)` and by a derived idempotency key. Re-importing the same line returns the
stored settlement; a different amount or reference is a conflict.

`asset:provider-receivable` is a claim on the external statement, not an API-queryable liquid
balance. The pool never derives revenue from provider balance snapshots.

## 6. Distribution

`POST /v1/admin/accounting/epochs/{revenueEpoch}/distribute` is idempotent per revenue epoch. It:

1. loads the accounting window and imported settlements;
2. freezes the final credit set in the window and hashes it (`weightsHash`); if a hash is already
   frozen and the credit set changed, distribution aborts instead of paying twice;
3. computes `fee = floor(gross * feeBps / 10_000)` per revenue source and `net = gross - fee`;
4. sends solo-identity net revenue to the bound solo subject;
5. pools epoch-scope totals and identity-scope revenue owned by unbound or PPLNS subjects;
6. splits the pool by `W_i = Σ weight` with integer largest-remainder rounding:
   `base_i = floor(pool * W_i / W)`, then one extra unit for the largest remainders, ties broken by
   ascending `userId`; the allocation sums exactly to the pool;
7. routes zero-weight or unmapped pool revenue to `equity:treasury` (never lost, never an IOU);
8. posts one balanced distribution transaction and stores `epoch_allocations`.

There is no floating point and no dust. Re-running distribution returns the same transaction and
allocations. Fee and revenue parameters are frozen in the window and cannot change after import.

## 7. Payout lifecycle

Destinations are Qubic identities: 60 uppercase letters encoding four canonical 8-byte fragments and
an in-range 18-bit checksum fragment. A user registers an address (`PUT /v1/me/payout-destination`),
which resets it to `unverified`; an admin verifies it. Changing a destination and withdrawing cannot
be combined, because a payout requires a pre-existing verified destination.

State machine for `payout_requests`:

```
requested --approve--> approved --mark paid(txReference)--> paid
    |                      |
    +------cancel----------+--> cancelled  (reserve released)
```

- **Request**: requires `Idempotency-Key`, a verified destination and sufficient derived payable.
  The ledger reserves the amount immediately (`payable -> liability:payout:<id>`). Overdraw is
  refused; the same key with the same amount replays the request, a different amount conflicts.
- **Approve**: admin only, from `requested`; idempotent.
- **Mark paid**: admin only, from `approved`, and requires a real external transaction reference
  matching `^[A-Za-z0-9][A-Za-z0-9:._-]{7,127}$`. The reserve is extinguished against the recognized
  receivable. Empty or malformed references are rejected, and the ledger refuses to claim more paid
  funds than have been recognized.
- **Cancel**: releases the reserve back to payable. A `paid` request cannot be cancelled, and a
  cancelled one cannot be paid.

No endpoint reports `paid` without an external reference. There is no automatic payout and no
provider transfer call.

## 8. API surface

All responses are `Cache-Control: no-store`; cookie mutations enforce trusted-origin/`Sec-Fetch-Site`
checks and rate limits; errors are typed `application/problem+json`.

User (session auth):

- `GET|PUT /v1/me/accounting-mode`
- `GET /v1/me/ledger/balance` — derived available/reserved/paid
- `GET /v1/me/ledger/credits?epoch=&limit=` — weight summary and credit detail, never currency
- `GET /v1/me/ledger/allocations`
- `GET|PUT /v1/me/payout-destination`
- `GET /v1/me/payouts`, `POST /v1/me/payouts`, `POST /v1/me/payouts/{id}/cancel`

Rig (read-only, `Authorization: Bearer gpr_...`):

- `GET /v1/rig/ledger/balance` — derived available/reserved/paid balance for the owning user
- `GET /v1/rig/ledger/credits?epoch=&limit=` — confirmed credits; no user id or identity
- `GET /v1/rig/ledger/payouts` — the owner's payout history without destination address or user id

These are the only HTTP routes that accept the GPP/1 rig token, and they are GET-only. They expose
no destination address, no user id and no mutations; all writes remain session-authenticated.

Admin:

- `PUT /v1/admin/accounting/modes`
- `PUT|DELETE /v1/admin/accounting/identities/{identity}/binding`
- `POST /v1/admin/accounting/credits`
- `POST /v1/admin/accounting/settlements`
- `POST /v1/admin/accounting/epochs/{revenueEpoch}/distribute`
- `GET /v1/admin/accounting/epochs/{revenueEpoch}`
- `GET /v1/admin/accounting/integrity`, `GET /v1/admin/accounting/audit`
- `GET /v1/admin/payouts`, `GET /v1/admin/payouts/{id}`
- `POST /v1/admin/payouts/{id}/approve|paid|cancel`
- `POST /v1/admin/payout-destinations/{userId}/verify`

Every accounting/payout mutation appends a `ledger_audit_events` row with actor, action, target and
redacted metadata.

## 9. Invariants

1. Every ledger transaction balances: `Σ debit = Σ credit > 0`; entries are append-only.
2. No float; all amounts and weights are integers in `QU`/weight units.
3. A credit exists iff a provider-final accepted share and explicit evidence exist, exactly once per
   share. Pending/retracted shares have zero weight.
4. Revenue is recognized exactly once per settlement line and only from an external statement
   reference; a closed/settled epoch is immutable.
5. Distribution conserves revenue: user nets + fee + treasury = imported gross, in exact integers.
6. The credit set hash is frozen at distribution; a changed set aborts.
7. Miner payable never goes negative; payouts reserve before approval and release only on
   cancellation.
8. `paid` requires an approved request and a real external transaction reference; no fake paid state.
9. Changing a payout destination resets verification and never happens in the same request as a
   withdrawal.

## 10. Failure handling

| Failure | Behaviour |
| --- | --- |
| No provider earnings/withdraw API | Block automatic payout; require an external statement and external signer |
| Balance delta contaminated by deposits/top-ups | Never used as revenue; import refuses without source/reference |
| Share accepted but not on-chain | Excluded unless an explicit epoch-close reconciliation is supplied |
| Pending/retracted verdict | Zero weight; cannot be credited |
| Late verdict after settlement | Next-epoch transaction/adjustment; never reopen a settled epoch |
| Credit set changed after freeze | Distribution aborts on the weights hash |
| Zero total weight | Revenue goes to `equity:treasury` and is audited |
| Overdraw request | `insufficient_funds`; no reserve is posted |
| Paid claim without reference | Rejected; `paid` is never inferred |
| Settlement amount conflict | `settlement_conflict`; the original line is unchanged |
| Ledger integrity failure | Admin integrity endpoint returns 409 and settlement should stop |
