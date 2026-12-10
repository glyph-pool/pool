import { eq, inArray, sql } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import { formatUnits, hashCanonical, LedgerValidationError, parseUnits } from "./money.ts";
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from "./schema.ts";

export type TransactionExecutor = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Minimal surface shared by the root database handle and a transaction. */
export interface Executor {
  select: Db["select"];
  insert: Db["insert"];
  update: Db["update"];
  delete: Db["delete"];
  execute: Db["execute"];
}

export type LedgerTransactionKind =
  | "revenue"
  | "distribution"
  | "payout_reserve"
  | "payout_release"
  | "payout_paid"
  | "adjustment"
  | "reversal";

const TRANSACTION_KINDS: Record<string, true> = {
  revenue: true,
  distribution: true,
  payout_reserve: true,
  payout_release: true,
  payout_paid: true,
  adjustment: true,
  reversal: true,
};

const ACCOUNT_KINDS: Record<string, true> = {
  asset: true,
  liability: true,
  income: true,
  expense: true,
  equity: true,
};

/** Accounts with a non-negative balance in their normal direction. */
function normalSide(kind: string): "debit" | "credit" | null {
  if (kind === "asset" || kind === "expense") return "debit";
  if (kind === "liability" || kind === "income" || kind === "equity") return "credit";
  return null;
}

export class LedgerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
  }
}

export interface PostingLine {
  account: string;
  debit?: bigint;
  credit?: bigint;
  memo?: string;
}

export interface PostTransactionInput {
  kind: LedgerTransactionKind;
  idempotencyKey: string;
  lines: PostingLine[];
  epoch?: number | null;
  refType?: string;
  refId?: string;
  memo?: string;
  reversesTxnId?: string;
  currency?: string;
}

export interface PostedTransaction {
  id: string;
  total: bigint;
  entryCount: number;
  created: boolean;
}

interface NormalizedLine {
  account: string;
  debit: bigint;
  credit: bigint;
  memo: string | null;
}

export function accountKind(code: string): string {
  const colon = code.indexOf(":");
  if (colon <= 0) {
    throw new LedgerValidationError(`invalid account code: ${code}`);
  }
  const kind = code.slice(0, colon);
  if (ACCOUNT_KINDS[kind] !== true) {
    throw new LedgerValidationError(`unknown account kind in ${code}`);
  }
  return kind;
}

function normalizeLines(lines: readonly PostingLine[]): {
  lines: NormalizedLine[];
  total: bigint;
  accounts: string[];
} {
  if (lines.length < 2) {
    throw new LedgerError("unbalanced", "a transaction needs at least two lines");
  }
  const normalized: NormalizedLine[] = [];
  let debits = 0n;
  let credits = 0n;
  for (const line of lines) {
    const debit = line.debit ?? 0n;
    const credit = line.credit ?? 0n;
    if (debit < 0n || credit < 0n) {
      throw new LedgerError("unbalanced", "debit and credit are non-negative");
    }
    if ((debit === 0n) === (credit === 0n)) {
      throw new LedgerError("unbalanced", "exactly one side of a line must be positive");
    }
    accountKind(line.account);
    debits += debit;
    credits += credit;
    normalized.push({
      account: line.account,
      debit,
      credit,
      memo: line.memo ?? null,
    });
  }
  if (debits !== credits || debits === 0n) {
    throw new LedgerError(
      "unbalanced",
      `debits (${formatUnits(debits)}) must equal credits (${formatUnits(credits)}) and be positive`,
    );
  }
  const accounts = [...new Set(normalized.map((line) => line.account))].sort();
  return { lines: normalized, total: debits, accounts };
}

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (error === null || typeof error !== "object") return false;
  if (!("code" in error) || error.code !== "23505") return false;
  if (!constraint) return true;
  return "constraint_name" in error && error.constraint_name === constraint;
}

async function existingByKey(
  executor: Executor,
  idempotencyKey: string,
): Promise<typeof ledgerTransactions.$inferSelect | null> {
  const rows = await executor
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.idempotencyKey, idempotencyKey))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Post one balanced, immutable double-entry transaction.
 *
 * Idempotency: the same key with the same canonical request returns the stored
 * transaction (`created: false`); the same key with different content is a
 * conflict. Balances are derived, and a posting that would make a liability or
 * an asset negative in its normal direction is refused. Per-account advisory
 * locks keep that guard correct under concurrency.
 */
export async function postTransactionTx(
  executor: Executor,
  input: PostTransactionInput,
): Promise<PostedTransaction> {
  if (TRANSACTION_KINDS[input.kind] !== true) {
    throw new LedgerValidationError(`unknown transaction kind: ${input.kind}`);
  }
  if (input.idempotencyKey.length === 0 || input.idempotencyKey.length > 200) {
    throw new LedgerValidationError("idempotency key must be 1..200 characters");
  }
  const currency = input.currency ?? "QU";
  if (currency !== "QU") {
    throw new LedgerValidationError("unsupported currency");
  }

  const { lines, total, accounts } = normalizeLines(input.lines);
  const requestHash = hashCanonical({
    kind: input.kind,
    idempotencyKey: input.idempotencyKey,
    epoch: input.epoch ?? null,
    refType: input.refType ?? null,
    refId: input.refId ?? null,
    memo: input.memo ?? null,
    reversesTxnId: input.reversesTxnId ?? null,
    currency,
    lines: lines.map((line) => ({
      account: line.account,
      debit: line.debit.toString(10),
      credit: line.credit.toString(10),
      memo: line.memo,
    })),
  });

  const existing = await existingByKey(executor, input.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new LedgerError(
        "idempotency_conflict",
        "idempotency key was already used for a different transaction",
      );
    }
    return {
      id: existing.id,
      total: BigInt(existing.total),
      entryCount: existing.entryCount,
      created: false,
    };
  }

  // Create any missing accounts in one statement; kinds are re-validated here
  // because the account code is the only input the caller supplies.
  if (accounts.length > 0) {
    await executor
      .insert(ledgerAccounts)
      .values(
        accounts.map((code) => ({
          code,
          kind: accountKind(code),
          currency,
        })),
      )
      .onConflictDoNothing({ target: ledgerAccounts.code });
  }

  // Serialise on every touched account in sorted order so concurrent postings
  // cannot both observe a stale balance.
  for (const code of accounts) {
    await executor.execute(sql`select pg_advisory_xact_lock(hashtext(${code})::bigint)`);
  }

  const balances = await executor
    .select({
      accountCode: ledgerEntries.accountCode,
      debit: sql<string>`coalesce(sum(${ledgerEntries.debit}), 0)`,
      credit: sql<string>`coalesce(sum(${ledgerEntries.credit}), 0)`,
    })
    .from(ledgerEntries)
    .where(inArray(ledgerEntries.accountCode, accounts))
    .groupBy(ledgerEntries.accountCode);

  const deltas = new Map<string, { debit: bigint; credit: bigint }>();
  for (const code of accounts) {
    deltas.set(code, { debit: 0n, credit: 0n });
  }
  for (const row of balances) {
    const delta = deltas.get(row.accountCode);
    if (delta) {
      delta.debit = parseUnits(row.debit, "debit");
      delta.credit = parseUnits(row.credit, "credit");
    }
  }
  for (const line of lines) {
    const delta = deltas.get(line.account);
    if (!delta) continue;
    delta.debit += line.debit;
    delta.credit += line.credit;
  }
  for (const [code, delta] of deltas) {
    const side = normalSide(accountKind(code));
    if (side === "credit" && delta.credit - delta.debit < 0n) {
      throw new LedgerError(
        "insufficient_funds",
        `account ${code} would go negative (${formatUnits(delta.credit - delta.debit)})`,
      );
    }
    if (side === "debit" && delta.debit - delta.credit < 0n) {
      throw new LedgerError(
        "insufficient_funds",
        `account ${code} would go negative (${formatUnits(delta.debit - delta.credit)})`,
      );
    }
  }

  let inserted: typeof ledgerTransactions.$inferSelect | undefined;
  try {
    const rows = await executor
      .insert(ledgerTransactions)
      .values({
        kind: input.kind,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        epoch: input.epoch ?? null,
        refType: input.refType ?? null,
        refId: input.refId ?? null,
        memo: input.memo ?? null,
        entryCount: lines.length,
        total: total.toString(10),
        reversesTxnId: input.reversesTxnId ?? null,
      })
      .returning();
    inserted = rows[0];
  } catch (error) {
    if (isUniqueViolation(error, "ledger_transactions_idempotency_key_unique")) {
      const raced = await existingByKey(executor, input.idempotencyKey);
      if (raced && raced.requestHash === requestHash) {
        return {
          id: raced.id,
          total: BigInt(raced.total),
          entryCount: raced.entryCount,
          created: false,
        };
      }
      throw new LedgerError(
        "idempotency_conflict",
        "idempotency key was already used for a different transaction",
      );
    }
    throw error;
  }
  if (!inserted) {
    throw new Error("ledger transaction insert returned no row");
  }

  await executor.insert(ledgerEntries).values(
    lines.map((line, index) => ({
      txnId: inserted.id,
      seq: index + 1,
      accountCode: line.account,
      debit: line.debit.toString(10),
      credit: line.credit.toString(10),
      currency,
      memo: line.memo,
    })),
  );

  return { id: inserted.id, total, entryCount: lines.length, created: true };
}

/** Run `postTransactionTx` in its own database transaction. */
export async function postTransaction(
  input: PostTransactionInput,
  database: Db = db,
): Promise<PostedTransaction> {
  return await database.transaction(async (tx) => postTransactionTx(tx, input));
}

/** Derived balance of one account in its normal direction. */
export async function accountBalance(code: string, executor: Executor = db): Promise<bigint> {
  const rows = await executor
    .select({
      debit: sql<string>`coalesce(sum(${ledgerEntries.debit}), 0)`,
      credit: sql<string>`coalesce(sum(${ledgerEntries.credit}), 0)`,
    })
    .from(ledgerEntries)
    .where(eq(ledgerEntries.accountCode, code));
  const row = rows[0];
  const debit = parseUnits(row?.debit ?? "0", "debit");
  const credit = parseUnits(row?.credit ?? "0", "credit");
  const side = normalSide(accountKind(code));
  return side === "debit" ? debit - credit : credit - debit;
}

/** Derived balances for every account carrying a given prefix. */
export async function accountBalancesByPrefix(
  prefix: string,
  executor: Executor = db,
): Promise<Map<string, bigint>> {
  const rows = await executor
    .select({
      accountCode: ledgerEntries.accountCode,
      debit: sql<string>`coalesce(sum(${ledgerEntries.debit}), 0)`,
      credit: sql<string>`coalesce(sum(${ledgerEntries.credit}), 0)`,
    })
    .from(ledgerEntries)
    .where(sql`${ledgerEntries.accountCode} like ${`${prefix}%`}`)
    .groupBy(ledgerEntries.accountCode);
  const result = new Map<string, bigint>();
  for (const row of rows) {
    const side = normalSide(accountKind(row.accountCode));
    const debit = parseUnits(row.debit, "debit");
    const credit = parseUnits(row.credit, "credit");
    result.set(row.accountCode, side === "debit" ? debit - credit : credit - debit);
  }
  return result;
}

export interface LedgerIntegrityReport {
  transactions: number;
  unbalanced: Array<{ txnId: string; total: string; debits: string; credits: string }>;
  duplicateKeys: number;
}

/**
 * Independent integrity sweep: every transaction's stored total must equal
 * both sides of its entries. Used by tests and the admin doctor endpoint.
 */
export async function ledgerIntegrity(executor: Executor = db): Promise<LedgerIntegrityReport> {
  const totals = await executor
    .select({
      txnId: ledgerTransactions.id,
      total: ledgerTransactions.total,
      debits: sql<string>`coalesce(sum(${ledgerEntries.debit}), 0)`,
      credits: sql<string>`coalesce(sum(${ledgerEntries.credit}), 0)`,
    })
    .from(ledgerTransactions)
    .leftJoin(ledgerEntries, eq(ledgerEntries.txnId, ledgerTransactions.id))
    .groupBy(ledgerTransactions.id, ledgerTransactions.total);
  const unbalanced: LedgerIntegrityReport["unbalanced"] = [];
  for (const row of totals) {
    const total = BigInt(row.total);
    if (total !== BigInt(row.debits) || total !== BigInt(row.credits)) {
      unbalanced.push({
        txnId: row.txnId,
        total: row.total,
        debits: row.debits,
        credits: row.credits,
      });
    }
  }
  const duplicateRows = await executor
    .select({
      key: ledgerTransactions.idempotencyKey,
      count: sql<string>`count(*)`,
    })
    .from(ledgerTransactions)
    .groupBy(ledgerTransactions.idempotencyKey)
    .having(sql`count(*) > 1`);
  return {
    transactions: totals.length,
    unbalanced,
    duplicateKeys: duplicateRows.length,
  };
}

/** Guard helper used by services that must assert an exact account balance. */
export async function requireAccountBalance(
  code: string,
  expected: bigint,
  executor: Executor = db,
): Promise<void> {
  const actual = await accountBalance(code, executor);
  if (actual !== expected) {
    throw new LedgerError(
      "balance_mismatch",
      `account ${code} expected ${formatUnits(expected)} but holds ${formatUnits(actual)}`,
    );
  }
}
