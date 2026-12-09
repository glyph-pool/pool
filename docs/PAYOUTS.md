# Payouts, ledger and reconciliation

Status: scaffold. This is the accounting contract for `src/ledger` and `src/payouts`; no payout code
is implemented. All amounts are integers in the smallest indivisible unit. Floating point is never
used.

## 1. Accounting model

PPLNS needs the epoch's provider-confirmed revenue, which is only known at close. Therefore:

- **Share verdicts create score weights, not currency.** An accepted share inserts one `credits` row
  whose `weight` is a positive integer. This is the miner's contribution to the PPLNS window.
- **Currency exists only in the double-entry ledger.** Revenue recognition and distribution postings
  happen at epoch close. There is no per-share currency credit.
- Miner-facing "pending" values are derived from weights and the current epoch estimate; they are
  never presented as a final balance.

Chart of accounts (all integer units, one currency per transaction):

| Account | Normal side | Meaning |
| --- | --- | --- |
| `asset:provider-balance` | debit | Pool funds held at the provider |
| `income:epoch:<epochId>` | credit | Provider-confirmed revenue for the epoch, zeroed at distribution |
| `liability:miner:<minerId>:payable` | credit | Closed, owed to a miner |
| `liability:payout:<payoutId>` | credit | Amounts in a signed/in-flight payout batch |
| `income:fee` | credit | Pool fee revenue |
| `equity:treasury` | credit | Retained pool funds and unallocated amounts |
| `expense:provider-fees` | debit | Provider fees, when itemized by the provider |
| `asset:payout-in-transit` | debit | Signed but not yet confirmed payout batches |

Posting flows:

1. **Revenue recognition** (when the provider confirms epoch earnings `R`):
   debit `asset:provider-balance` `R`, credit `income:epoch:<id>` `R`.
2. **Distribution** (at close, after PPLNS):
   debit `income:epoch:<id>` `R`, credit `liability:miner:<id>:payable` for each `P_i`, credit
   `income:fee` for the fee, and credit `equity:treasury` for any unallocated remainder. The fee is
   part of `R`; the sum of all credits equals `R`.
3. **Payout signing**: debit each miner payable `P_i`, credit `liability:payout:<id>` `P_i`; or keep
   the payable until confirmation and only move the batch into clearing when signed. Either way the
   batch total equals the sum of items and the clearing account nets to zero on confirmation.
4. **Payout confirmation**: debit `liability:payout:<id>`, credit `asset:provider-balance`.
5. **Failure/reversal**: the exact reverse of the signing transaction; the amount returns to
   `liability:miner:<id>:payable`. A confirmed on-chain payout is never reversed by editing a row;
   a new adjustment is posted.

Provider fees are either already netted out of `R` (preferred, if the provider reports distributable
revenue) or itemized as `expense:provider-fees` with a corresponding credit. The choice is fixed per
epoch in `epochs.config` and must match the receipt.

## 2. PPLNS definition

For epoch `e`:

- `W_e` is the PPLNS window: the last `N` accepted share credits in provider receipt order,
  constrained to at most `K` epochs (`windowEpochs`). Both `N` and `K` are snapshotted into
  `epochs.config` when the epoch opens; a config change applies to the next epoch.
- `w_s` is the weight of share `s`: the scorer's integer score when the share was accepted by the
  provider. If the local scorer produced no score for a provider-accepted share, the job difficulty
  is used and an audit event records the fallback.
- A share contributes to `W_e` only if its provider verdict at close is `accepted`. Rejected,
  orphaned, stale or unresolved shares contribute zero.
- `W_i = Σ_{s ∈ W_e, miner(s)=i} w_s` is the miner's weight, and `W = Σ_i W_i`.
- `R_e` is the provider-confirmed distributable revenue for the epoch, excluding provider fees.
- `f` is the pool fee in basis points, snapshotted at epoch open. `fee = floor(R_e · f / 10 000)`
  and `D_e = R_e − fee`.

If `W = 0`, no distribution occurs: `R_e` is posted to `equity:treasury` and the epoch closes with
an audit event. If `R_e ≤ 0`, no payout is created and the variance is investigated.

Raw payout:

$$
P_i^{raw} = \frac{D_e \cdot W_i}{W}
$$

Base and remainder:

$$
P_i^{base} = \left\lfloor \frac{D_e \cdot W_i}{W} \right\rfloor, \qquad
r_i = (D_e \cdot W_i) \bmod W
$$

Let `Δ = D_e − Σ_i P_i^base`. Sort miners by descending `r_i`, then ascending miner UUID as a
deterministic tie-break, and add one unit to the first `Δ` miners. Then:

$$
\sum_i P_i = D_e
$$

exactly, in integer units, with no dust and no floating-point rounding. The deterministic order is
part of the published payout snapshot so anyone can recompute it.

Minimum payout `m` (config): items with `P_i < m` are not included in the signed batch. Their amount
stays in `liability:miner:<id>:payable` and rolls into a later batch. Amounts are never forfeited or
moved to the treasury because they are small.

Batches are capped by item count and total amount. A large epoch may produce several batches, each
with its own idempotency key and receipt; the union must equal the epoch distribution exactly.

## 3. Epoch close

The closer runs as a leader-elected job and is idempotent. Each step records its state before moving
on, so a crash resumes rather than recomputes.

| Step | Action | Failure behaviour |
| --- | --- | --- |
| 0 | Confirm provider phase is closed/final; SSE is caught up; assignments drained | Wait and retry; never close early |
| 1 | Acquire advisory lock on `epochs.epoch_index`; transition `open → closing` | Another closer holds the lock; exit |
| 2 | Stop accepting new shares for the epoch; in-flight shares get a bounded grace window | Unfinished shares stay pending; excluded from this close |
| 3 | Resolve every unresolved share via `solutions/{dedupId}` until the resolution deadline | Unresolved shares are excluded and carried to the next epoch's reconciliation |
| 4 | Freeze `W_e` and total weights; hash the ordered share set | Any mismatch aborts and pages |
| 5 | Obtain provider-confirmed revenue `R_e`, epoch balance and attestations | Hold in `closing`; do not estimate |
| 6 | Compute fee, `D_e`, `P_i`, minimum-payout carries, deterministic tie-breaks | Recompute from frozen snapshot only |
| 7 | Post revenue recognition and distribution ledger transactions | Transaction rolls back atomically |
| 8 | Create `payouts` and `payout_items` in `draft` with the distribution txn ID | Retry with the same epoch key |
| 9 | Compute the ledger transaction hash chain and epoch Merkle root; store it | Retry; root is deterministic |
| 10 | Transition `closed`, then `settled` only after approval/signing/confirmation | Late verdicts become next-epoch adjustments |

Closing is blocked if any of these hold:

- provider balance and verdict totals disagree beyond zero tolerance;
- a share accepted by the provider has no credit weight;
- the ledger does not balance;
- the epoch root was already published with a different value;
- the payout destination of an included miner is missing or unverified.

## 4. Reconciliation

Three independent reconciliations run before and after settlement.

### 4.1 Verdict reconciliation

For each share in the epoch:

- provider verdict `accepted` must have exactly one final weight credit;
- `rejected`, `orphaned` or `stale` must have no weight;
- every `provider_dedup_id` must resolve to exactly one provider solution;
- late or revised verdicts are adopted as new `verdicts` revisions and applied as next-epoch
  adjustments, never as edits to a closed epoch.

### 4.2 Balance reconciliation

With `B_open` and `B_close` the provider balance at epoch start and after settlement:

$$
B_{open} + \sum R_e - \sum \text{confirmed payouts} = B_{close}
$$

The comparison uses provider-confirmed amounts only. Pending/in-flight payouts are excluded from
the right side and tracked in clearing. Tolerance is **zero**; any difference blocks payout approval
and raises a critical incident. A difference caused by provider reporting lag is resolved by
re-reading `balance`, `metrics` and `attestations`, never by adjusting the ledger to match.

### 4.3 Share-to-ledger reconciliation

- Sum of accepted weights in the frozen window equals the sum of credits used in the formula.
- Sum of payout items plus minimum-payout carries equals the distribution transaction.
- Sum of distribution transaction entries equals `R_e`.
- Epoch Merkle root recomputes from entries.

## 5. Double-entry invariants

These are enforced in code and by database constraints/triggers:

1. Every transaction has at least two entries; `Σ debit = Σ credit > 0`; one currency.
2. Debit and credit are non-negative; exactly one side is positive per entry.
3. Entries are immutable. Corrections are reversal/adjustment transactions with a reference to the
   original transaction.
4. `liability:miner:*:payable` never goes negative. An overpayment risk is held in
   `equity:treasury` or blocked, never represented as a negative payable.
5. `liability:payout:<id>` equals the unsigned items of that batch and reaches zero after
   confirmation or reversal.
6. A payout's `gross = fee + net`; the sum of items equals `net` less carries.
7. `asset:provider-balance` changes only via provider-confirmed revenue and confirmed payouts.
8. No balance is stored as a mutable column. Balances are derived from entries; cached balances are
   rebuildable and labeled as caches.
9. Reserved/held amounts are explicit accounts, not comments or flags on entries.
10. Every entry references an epoch, payout, share or adjustment through `ref_type`/`ref_id` or a
    transaction header.

## 6. Signer isolation and KMS

The payout signer is a separate service, outside the pool image and process:

- **No database credentials.** It receives a payout request, approval bundle and canonical batch;
  it does not query the pool database.
- **No provider credentials.** It cannot read assignments or submit mining solutions.
- **Non-exportable key.** The signing key lives in KMS/HSM; the signer calls `Sign` and never sees
  private key material. Key use is restricted to the signer's IAM role and a dedicated key ID.
- **mTLS + request authentication.** Only the pool's payout role can call the signer. Requests also
  carry a short-lived, audience-bound token and an idempotency key.
- **Policy engine.** The signer independently checks:
  - epoch is not already signed and the batch ID is unused;
  - canonical batch hash matches the approved hash;
  - sum of items equals the approved total;
  - per-item cap, batch cap and daily cap;
  - every destination is on the approved allowlist derived from provider identities;
  - two distinct admin approvals are present, each bound to a fresh step-up session and recorded
    with an approval signature from an admin-held key (passkey/security key), not a reusable
    password;
  - approvals are fresh (within 30 minutes) and the approvers are not the batch creator.
- **Replay protection.** `signer_request_id`, epoch, and a monotonic nonce are stored; a repeated
  request returns the original signature, a conflicting one is rejected.
- **Audit.** Every sign attempt, policy decision and signature is logged with the batch hash,
  approver IDs, key ID and outcome.

The pool process never holds a signing key, never constructs a raw transaction outside the signer's
canonical format, and cannot bypass the signer by calling the provider directly.

## 7. Signed receipts

A receipt is produced for every signed batch and every epoch distribution. Canonical JSON uses
RFC 8785 JCS; the hash is SHA-256 over the canonical bytes, domain-separated by the receipt type.

Receipt fields:

| Field | Meaning |
| --- | --- |
| `version` | Receipt format version |
| `pool` | Pool identifier and domain |
| `epoch` | Epoch index and epoch UUID |
| `ledgerRoot` | Merkle root of the epoch's ledger transactions |
| `shareSetHash` | Hash of the frozen ordered accepted share set |
| `gross`, `fee`, `net` | Integer amounts |
| `itemRoot` | Merkle root of payout items (miner ID hash, amount, destination hash) |
| `previousReceiptHash` | Chain link to the previous epoch receipt |
| `signerKeyId`, `algorithm` | KMS key identity |
| `signedAt` | UTC timestamp |
| `transactions` | Confirmed payout transaction IDs (or empty until confirmed) |

The receipt is signed by KMS, stored immutably, and referenced by `payouts.receipt_hash`. Miners can
verify:

1. their item is included in `itemRoot`;
2. the item root and distribution are included in `ledgerRoot`;
3. the receipt signature corresponds to the published pool key;
4. the previous receipt hash chain is unbroken.

A receipt is published only after every batch of the epoch is signed or explicitly carried. A
partially signed epoch publishes a partial receipt marked `complete: false`; the final receipt
supersedes it with the same `previousReceiptHash` link.

## 8. Ledger hash publication

- Each `ledger_transactions` row stores `prev_hash` and `hash`, forming a hash chain:
  `H = SHA-256(domain || prev_hash || canonical(txn))`.
- The epoch Merkle root is computed over transaction hashes in `(created_at, id)` order. The root,
  share-set hash and receipt hash are stored on the epoch and published.
- Publication channels:
  - `GET /v1/public/epochs/{epochIndex}` includes `ledgerRoot`, `receiptHash` and `publishedAt`;
  - an immutable JSON object under the public R2 bucket (`ledger/<epoch>.json`) with the root,
    receipts and payout transaction IDs;
  - the admin receipt endpoint returns the full canonical receipt and proofs.
- Re-publication with a different root is impossible; the closer compares the stored root before
  writing. A corrupted root blocks settlement and pages.
- Roots are retained for the life of the financial record (7 years).

## 9. No custody shortcuts

Forbidden, without exception:

- private keys in the pool process, environment, database, logs or repo;
- manual SQL balance edits, "adjust credit" endpoints, or off-ledger IOUs;
- paying from the API process or bypassing the signer;
- skipping the ledger because "the provider already tracks it";
- treating an unconfirmed/unsigned payout as final;
- paying a destination that is not bound to the miner's verified provider identity;
- changing a payout destination and paying in the same request (cooling period and re-verification
  apply);
- deleting or rewriting ledger entries to fix a discrepancy;
- using Glyph API or public network data to decide payouts;
- contacting a Qubic node directly.

A payout incident is handled by stopping payouts, preserving the ledger, reconciling with the
provider and publishing an incident note with the affected epochs. Corrections are new transactions.

## 10. Failure handling

| Failure | Behaviour |
| --- | --- |
| Provider balance mismatch | Block approval; keep epoch `closing`; page on-call |
| Late accepted verdict | Add weight/amount as next-epoch adjustment; never reopen a settled payout |
| Late rejected verdict after payout | Negative adjustment against future payable; no chain clawback |
| Signer unavailable | Payout stays `approved`; retry idempotently; no manual signature |
| Signer policy rejection | Payout `failed`; audit; requires a new approval after fixing the cause |
| Broadcast ambiguous | Query provider transaction/balance; never re-sign a new nonce blindly |
| Confirmed but receipt write failed | Rebuild receipt from stored ledger; the root is deterministic |
| Duplicate close job | Advisory lock + epoch status guard; one distribution transaction |
| Treasury shortfall | Halt payouts; investigate; no partial IOU distribution |
