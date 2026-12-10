import { count, sql } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import { ledgerIntegrity, payoutRequests } from "../ledger/index.ts";

export interface PayoutMetrics {
  /** Request count by payout status; statuses with no rows are absent. */
  byStatus: Record<string, number>;
  /** Sum of `requested` + `approved` amounts, in ledger units. */
  pendingAmount: number;
  pendingRequests: number;
}

export interface AccountingMetricsSnapshot {
  ledger: {
    transactions: number;
    unbalancedTransactions: number;
    duplicateIdempotencyKeys: number;
    /** When the integrity sweep that produced these values ran. */
    checkedAt: number;
  } | null;
  payouts: PayoutMetrics | null;
}

interface CachedIntegrity {
  checkedAt: number;
  transactions: number;
  unbalancedTransactions: number;
  duplicateIdempotencyKeys: number;
}

const INTEGRITY_CACHE_MS = 60_000;
let integrityCache: CachedIntegrity | null = null;
let integrityInflight: Promise<CachedIntegrity | null> | null = null;

/** Tests reset this so an observation from another case is never reused. */
export function resetAccountingMetricsCache(): void {
  integrityCache = null;
  integrityInflight = null;
}

async function readIntegrity(
  database: Db,
  now: number,
  cacheMs: number,
): Promise<CachedIntegrity | null> {
  if (integrityCache && now - integrityCache.checkedAt < cacheMs) {
    return integrityCache;
  }
  if (integrityInflight) return await integrityInflight;
  const startedAt = now;
  integrityInflight = (async () => {
    try {
      const report = await ledgerIntegrity(database);
      const observed: CachedIntegrity = {
        checkedAt: startedAt,
        transactions: report.transactions,
        unbalancedTransactions: report.unbalanced.length,
        duplicateIdempotencyKeys: report.duplicateKeys,
      };
      integrityCache = observed;
      return observed;
    } catch {
      return null;
    } finally {
      integrityInflight = null;
    }
  })();
  return await integrityInflight;
}

async function readPayouts(database: Db): Promise<PayoutMetrics | null> {
  try {
    const rows = await database
      .select({
        status: payoutRequests.status,
        requests: count(),
        amount: sql<string>`coalesce(sum(${payoutRequests.amount}), 0)`,
      })
      .from(payoutRequests)
      .groupBy(payoutRequests.status);
    const byStatus: Record<string, number> = {};
    let pendingAmount = 0;
    let pendingRequests = 0;
    for (const row of rows) {
      byStatus[row.status] = Number(row.requests);
      if (row.status === "requested" || row.status === "approved") {
        pendingAmount += Number(row.amount);
        pendingRequests += Number(row.requests);
      }
    }
    return { byStatus, pendingAmount, pendingRequests };
  } catch {
    return null;
  }
}

/**
 * Real ledger/payout values for `/metrics`. Nothing is synthesized: a failed
 * query omits the family instead of reporting zero, and the integrity sweep is
 * cached because it scans every transaction.
 */
export async function readAccountingMetrics(
  options: { database?: Db; now?: () => number; integrityCacheMs?: number } = {},
): Promise<AccountingMetricsSnapshot> {
  const database = options.database ?? db;
  const now = (options.now ?? Date.now)();
  const [integrity, payouts] = await Promise.all([
    readIntegrity(database, now, options.integrityCacheMs ?? INTEGRITY_CACHE_MS),
    readPayouts(database),
  ]);
  return {
    ledger:
      integrity === null
        ? null
        : {
            transactions: integrity.transactions,
            unbalancedTransactions: integrity.unbalancedTransactions,
            duplicateIdempotencyKeys: integrity.duplicateIdempotencyKeys,
            checkedAt: integrity.checkedAt,
          },
    payouts,
  };
}
