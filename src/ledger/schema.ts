import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "uuidv7";
import { shares } from "../mining/schema.ts";

/**
 * Chart of accounts.
 *
 * Codes are stable, human-readable and hierarchical:
 * `asset:provider-receivable`, `liability:miner:<userId>:payable`,
 * `liability:payout:<payoutId>`, `income:epoch:<revenueEpoch>`,
 * `income:fee`, `equity:treasury`.
 *
 * Accounts are created on demand inside the posting transaction. A balance is
 * never stored here; it is always derived from entries.
 */
export const ledgerAccounts = pgTable(
  "ledger_accounts",
  {
    code: text("code").primaryKey(),
    kind: text("kind").notNull(),
    ownerType: text("owner_type"),
    ownerId: text("owner_id"),
    currency: text("currency").notNull().default("QU"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("ledger_accounts_owner_idx").on(table.ownerType, table.ownerId),
    check(
      "ledger_accounts_kind_check",
      sql`${table.kind} in ('asset', 'liability', 'income', 'expense', 'equity')`,
    ),
  ],
);

/**
 * Immutable transaction header.
 *
 * `idempotency_key` makes retries safe: the same key with the same request
 * hash returns the stored transaction, the same key with a different request
 * is a conflict. `total` is the sum of debits, which must equal the sum of
 * credits (enforced by the posting service and re-checked on read).
 */
export const ledgerTransactions = pgTable(
  "ledger_transactions",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    kind: text("kind").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    /** Revenue epoch this transaction belongs to, when applicable. */
    epoch: integer("epoch"),
    refType: text("ref_type"),
    refId: text("ref_id"),
    memo: text("memo"),
    entryCount: integer("entry_count").notNull(),
    total: numeric("total", { precision: 38, scale: 0 }).notNull(),
    reversesTxnId: uuid("reverses_txn_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("ledger_transactions_idempotency_key_unique").on(table.idempotencyKey),
    index("ledger_transactions_epoch_idx").on(table.epoch),
    index("ledger_transactions_created_idx").on(table.createdAt, table.id),
  ],
);

/**
 * Immutable double-entry lines.
 *
 * Exactly one side of every line is positive. The posting service rejects an
 * unbalanced transaction before writing; the checks below make malformed lines
 * impossible even for a direct SQL write.
 */
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    txnId: uuid("txn_id")
      .notNull()
      .references(() => ledgerTransactions.id, { onDelete: "restrict" }),
    seq: integer("seq").notNull(),
    accountCode: text("account_code")
      .notNull()
      .references(() => ledgerAccounts.code, { onDelete: "restrict" }),
    debit: numeric("debit", { precision: 38, scale: 0 }).notNull().default("0"),
    credit: numeric("credit", { precision: 38, scale: 0 }).notNull().default("0"),
    currency: text("currency").notNull().default("QU"),
    memo: text("memo"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("ledger_entries_txn_seq_unique").on(table.txnId, table.seq),
    index("ledger_entries_account_idx").on(table.accountCode, table.createdAt),
    check(
      "ledger_entries_one_side_check",
      sql`${table.debit} >= 0 and ${table.credit} >= 0 and (${table.debit} = 0) <> (${table.credit} = 0)`,
    ),
  ],
);

/**
 * Accounting mode per subject.
 *
 * `subject_type` is `user` or `rig`; a rig row overrides the owning user's
 * row. Absent rows fall back to `pplns`. This table is deliberately separate
 * from the rig and user tables so mining code never depends on accounting.
 */
export const accountModes = pgTable(
  "account_modes",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    mode: text("mode").notNull(),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("account_modes_subject_unique").on(table.subjectType, table.subjectId),
    check("account_modes_subject_type_check", sql`${table.subjectType} in ('user', 'rig')`),
    check("account_modes_mode_check", sql`${table.mode} in ('solo', 'pplns')`),
  ],
);

/**
 * Frozen accounting window for one revenue epoch.
 *
 * `work_epoch` names the epoch that produced the weighted shares; `revenue_epoch`
 * is the epoch whose externally settled revenue pays for them. The two are
 * stored separately because revenue lags work by at least one epoch. A window
 * covers `window_epochs` consecutive work epochs ending at `work_epoch`.
 */
export const ledgerEpochWindows = pgTable(
  "ledger_epoch_windows",
  {
    revenueEpoch: integer("revenue_epoch").primaryKey(),
    workEpoch: integer("work_epoch").notNull(),
    windowEpochs: integer("window_epochs").notNull().default(1),
    feeBps: integer("fee_bps").notNull().default(0),
    status: text("status").notNull().default("open"),
    weightsHash: text("weights_hash"),
    config: jsonb("config"),
    frozenAt: timestamp("frozen_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "ledger_epoch_windows_status_check",
      sql`${table.status} in ('open', 'frozen', 'settled')`,
    ),
    check("ledger_epoch_windows_fee_check", sql`${table.feeBps} between 0 and 10000`),
    check("ledger_epoch_windows_window_check", sql`${table.windowEpochs} >= 1`),
    check(
      "ledger_epoch_windows_epoch_order_check",
      sql`${table.revenueEpoch} > ${table.workEpoch}`,
    ),
  ],
);

/**
 * Explicit operator mapping from a provider identity to a pool user (and
 * optionally a rig). Solo accounting credits this identity's settled revenue to
 * the mapped user only; an unmapped identity can never be paid solo.
 */
export const identityBindings = pgTable(
  "identity_bindings",
  {
    identity: text("identity").primaryKey(),
    userId: text("user_id").notNull(),
    rigId: text("rig_id"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("identity_bindings_user_idx").on(table.userId)],
);

/**
 * Provider-final, explicitly evidenced share credits.
 *
 * A row exists only when the share already has a provider-final `accepted`
 * verdict and the operator has supplied either an on-chain commit proof or an
 * epoch-close reconciliation reference. Pending, retracted, rejected and
 * unresolved shares never appear here. `weight` is a score weight, never
 * currency, and `(share_id)` is unique so one share can be credited once.
 */
export const shareCredits = pgTable(
  "share_credits",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    shareId: uuid("share_id")
      .notNull()
      .references(() => shares.id, { onDelete: "restrict" }),
    jobId: text("job_id").notNull(),
    userId: text("user_id").notNull(),
    rigId: text("rig_id"),
    identity: text("identity").notNull(),
    mode: text("mode").notNull(),
    workEpoch: integer("work_epoch").notNull(),
    providerReference: text("provider_reference").notNull(),
    providerScore: numeric("provider_score", { precision: 78, scale: 0 }).notNull(),
    providerShift: integer("provider_shift").notNull().default(0),
    weight: numeric("weight", { precision: 78, scale: 0 }).notNull(),
    formula: text("formula").notNull(),
    evidence: text("evidence").notNull(),
    evidenceRef: text("evidence_ref").notNull(),
    onchainTick: bigint("onchain_tick", { mode: "number" }),
    onchainIndex: bigint("onchain_index", { mode: "number" }),
    status: text("status").notNull().default("final"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("share_credits_share_unique").on(table.shareId),
    index("share_credits_epoch_user_idx").on(table.workEpoch, table.userId),
    index("share_credits_identity_epoch_idx").on(table.identity, table.workEpoch),
    check("share_credits_status_check", sql`${table.status} in ('final', 'reversed')`),
    check("share_credits_evidence_check", sql`${table.evidence} in ('onchain', 'epoch_close')`),
    check("share_credits_mode_check", sql`${table.mode} in ('solo', 'pplns')`),
    check("share_credits_weight_check", sql`${table.weight} > 0`),
  ],
);

/**
 * One explicitly evidenced credit batch. The batch is the idempotency unit for
 * share ingestion and carries the hash of the exact confirmed share set, so a
 * replay with a different set is refused instead of silently re-crediting.
 */
export const shareCreditBatches = pgTable(
  "share_credit_batches",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    workEpoch: integer("work_epoch").notNull(),
    evidence: text("evidence").notNull(),
    evidenceRef: text("evidence_ref").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    shareSetHash: text("share_set_hash").notNull(),
    shareCount: integer("share_count").notNull(),
    creditedCount: integer("credited_count").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("share_credit_batches_idempotency_unique").on(table.idempotencyKey),
    uniqueIndex("share_credit_batches_evidence_unique").on(
      table.workEpoch,
      table.evidence,
      table.evidenceRef,
    ),
    index("share_credit_batches_epoch_idx").on(table.workEpoch),
    check(
      "share_credit_batches_evidence_check",
      sql`${table.evidence} in ('onchain', 'epoch_close')`,
    ),
  ],
);

/**
 * Externally sourced revenue settlement.
 *
 * The provider API exposes no earnings, transfer or withdrawal endpoint. Every
 * row therefore requires an operator-supplied `source` and `reference` to an
 * out-of-band statement. `scope = 'epoch'` is one total for the revenue epoch;
 * `scope = 'identity'` is one identity's realized revenue. The two scopes
 * cannot be mixed for the same revenue epoch (validated by the service).
 */
export const revenueSettlements = pgTable(
  "revenue_settlements",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    revenueEpoch: integer("revenue_epoch").notNull(),
    workEpoch: integer("work_epoch").notNull(),
    scope: text("scope").notNull(),
    /** Empty for `scope = 'epoch'`. */
    identity: text("identity").notNull().default(""),
    amount: numeric("amount", { precision: 38, scale: 0 }).notNull(),
    feeBps: integer("fee_bps").notNull().default(0),
    source: text("source").notNull(),
    reference: text("reference").notNull(),
    evidenceHash: text("evidence_hash").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("recorded"),
    importedBy: text("imported_by"),
    ledgerTxnId: uuid("ledger_txn_id").references(() => ledgerTransactions.id, {
      onDelete: "restrict",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("revenue_settlements_epoch_identity_unique").on(table.revenueEpoch, table.identity),
    uniqueIndex("revenue_settlements_idempotency_unique").on(table.idempotencyKey),
    index("revenue_settlements_epoch_idx").on(table.revenueEpoch),
    check("revenue_settlements_scope_check", sql`${table.scope} in ('identity', 'epoch')`),
    check("revenue_settlements_status_check", sql`${table.status} in ('recorded', 'distributed')`),
    check("revenue_settlements_amount_check", sql`${table.amount} > 0`),
    check("revenue_settlements_fee_check", sql`${table.feeBps} between 0 and 10000`),
    check(
      "revenue_settlements_identity_check",
      sql`(${table.scope} = 'epoch' and ${table.identity} = '') or (${table.scope} = 'identity' and ${table.identity} <> '')`,
    ),
  ],
);

/**
 * Deterministic per-user result of distributing one revenue epoch. These rows
 * are a report of the distribution transaction, never a mutable balance.
 */
export const epochAllocations = pgTable(
  "epoch_allocations",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    revenueEpoch: integer("revenue_epoch").notNull(),
    workEpoch: integer("work_epoch").notNull(),
    userId: text("user_id").notNull(),
    mode: text("mode").notNull(),
    weight: numeric("weight", { precision: 78, scale: 0 }).notNull().default("0"),
    grossAmount: numeric("gross_amount", { precision: 38, scale: 0 }).notNull(),
    feeAmount: numeric("fee_amount", { precision: 38, scale: 0 }).notNull(),
    netAmount: numeric("net_amount", { precision: 38, scale: 0 }).notNull(),
    ledgerTxnId: uuid("ledger_txn_id")
      .notNull()
      .references(() => ledgerTransactions.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("epoch_allocations_epoch_user_unique").on(table.revenueEpoch, table.userId),
    index("epoch_allocations_user_idx").on(table.userId, table.revenueEpoch),
    check("epoch_allocations_mode_check", sql`${table.mode} in ('solo', 'pplns')`),
    check("epoch_allocations_net_check", sql`${table.netAmount} >= 0`),
  ],
);

/**
 * Miner payout destination. A destination starts unverified, must be a valid
 * Qubic address, and can only be used after an admin verifies it. Changing the
 * address resets verification, so a payout can never combine a destination
 * change with a withdrawal.
 */
export const payoutDestinations = pgTable(
  "payout_destinations",
  {
    userId: text("user_id").primaryKey(),
    address: text("address").notNull(),
    status: text("status").notNull().default("unverified"),
    verifiedBy: text("verified_by"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("payout_destinations_status_check", sql`${table.status} in ('unverified', 'verified')`),
    check("payout_destinations_address_check", sql`${table.address} ~ '^[A-Z]{60}$'`),
  ],
);

/**
 * Withdrawal request lifecycle: `requested -> approved -> paid`, plus
 * `cancelled` from either pre-paid state. Funds are reserved in the ledger when
 * the request is created and released on cancellation. `paid` can only be set
 * by an admin with a real external transaction reference; there is no provider
 * transfer API, so a paid row is a statement about an out-of-band transfer.
 */
export const payoutRequests = pgTable(
  "payout_requests",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    userId: text("user_id").notNull(),
    amount: numeric("amount", { precision: 38, scale: 0 }).notNull(),
    address: text("address").notNull(),
    status: text("status").notNull().default("requested"),
    idempotencyKey: text("idempotency_key").notNull(),
    reserveTxnId: uuid("reserve_txn_id")
      .notNull()
      .references(() => ledgerTransactions.id, { onDelete: "restrict" }),
    settleTxnId: uuid("settle_txn_id").references(() => ledgerTransactions.id, {
      onDelete: "restrict",
    }),
    txReference: text("tx_reference"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    paidBy: text("paid_by"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    cancelledBy: text("cancelled_by"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("payout_requests_user_idempotency_unique").on(table.userId, table.idempotencyKey),
    index("payout_requests_user_created_idx").on(table.userId, table.createdAt),
    index("payout_requests_status_idx").on(table.status),
    check(
      "payout_requests_status_check",
      sql`${table.status} in ('requested', 'approved', 'paid', 'cancelled')`,
    ),
    check("payout_requests_amount_check", sql`${table.amount} > 0`),
    check("payout_requests_address_check", sql`${table.address} ~ '^[A-Z]{60}$'`),
  ],
);

/** Append-only audit trail for accounting and payout actions. */
export const ledgerAuditEvents = pgTable(
  "ledger_audit_events",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    requestId: text("request_id"),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("ledger_audit_events_target_idx").on(table.targetType, table.targetId, table.createdAt),
    index("ledger_audit_events_actor_idx").on(table.actorId, table.createdAt),
    index("ledger_audit_events_action_idx").on(table.action, table.createdAt),
  ],
);

export type LedgerAccountRow = typeof ledgerAccounts.$inferSelect;
export type LedgerTransactionRow = typeof ledgerTransactions.$inferSelect;
export type LedgerEntryRow = typeof ledgerEntries.$inferSelect;
export type AccountModeRow = typeof accountModes.$inferSelect;
export type LedgerEpochWindowRow = typeof ledgerEpochWindows.$inferSelect;
export type IdentityBindingRow = typeof identityBindings.$inferSelect;
export type ShareCreditRow = typeof shareCredits.$inferSelect;
export type ShareCreditBatchRow = typeof shareCreditBatches.$inferSelect;
export type RevenueSettlementRow = typeof revenueSettlements.$inferSelect;
export type EpochAllocationRow = typeof epochAllocations.$inferSelect;
export type PayoutDestinationRow = typeof payoutDestinations.$inferSelect;
export type PayoutRequestRow = typeof payoutRequests.$inferSelect;
export type LedgerAuditEventRow = typeof ledgerAuditEvents.$inferSelect;
