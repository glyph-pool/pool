import { inArray } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../../src/db/client.ts";
import {
  accountBalance,
  LedgerError,
  ledgerIntegrity,
  postTransaction,
} from "../../src/ledger/posting.ts";
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from "../../src/ledger/schema.ts";

const suffix = uuidv7().replaceAll("-", "");
const assetAccount = `asset:test-${suffix}`;
const emptyAssetAccount = `asset:test-empty-${suffix}`;
const equityAccount = `equity:test-${suffix}`;
const liabilityAccount = `liability:test-${suffix}`;
const keys = new Set<string>();
const accounts = [assetAccount, emptyAssetAccount, equityAccount, liabilityAccount];

function key(name: string): string {
  const value = `test:${suffix}:${name}`;
  keys.add(value);
  return value;
}

afterAll(async () => {
  const txns = await db
    .select({ id: ledgerTransactions.id })
    .from(ledgerTransactions)
    .where(inArray(ledgerTransactions.idempotencyKey, [...keys]));
  const ids = txns.map((row) => row.id);
  if (ids.length > 0) {
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.txnId, ids));
    await db.delete(ledgerTransactions).where(inArray(ledgerTransactions.id, ids));
  }
  await db.delete(ledgerAccounts).where(inArray(ledgerAccounts.code, accounts));
  await closeDatabase();
});

describe("double-entry posting", () => {
  it("posts a balanced transaction and derives both balances", async () => {
    const idempotencyKey = key("balanced");
    const posted = await postTransaction({
      kind: "adjustment",
      idempotencyKey,
      lines: [
        { account: assetAccount, debit: 1234n },
        { account: equityAccount, credit: 1234n },
      ],
    });

    expect(posted.created).toBe(true);
    expect(posted.total).toBe(1234n);
    expect(posted.entryCount).toBe(2);
    expect(await accountBalance(assetAccount)).toBe(1234n);
    expect(await accountBalance(equityAccount)).toBe(1234n);
  });

  it("replays the same idempotency key without duplicating entries", async () => {
    const idempotencyKey = key("replay");
    const request = {
      kind: "adjustment" as const,
      idempotencyKey,
      lines: [
        { account: assetAccount, debit: 10n },
        { account: equityAccount, credit: 10n },
      ],
    };
    const first = await postTransaction(request);
    const second = await postTransaction(request);
    expect(second.id).toBe(first.id);
    expect(second.created).toBe(false);

    const entries = await db
      .select({ id: ledgerEntries.id })
      .from(ledgerEntries)
      .where(inArray(ledgerEntries.txnId, [first.id]));
    expect(entries).toHaveLength(2);
  });

  it("refuses a reused key with different content", async () => {
    const idempotencyKey = key("conflict");
    await postTransaction({
      kind: "adjustment",
      idempotencyKey,
      lines: [
        { account: assetAccount, debit: 5n },
        { account: equityAccount, credit: 5n },
      ],
    });
    await expect(
      postTransaction({
        kind: "adjustment",
        idempotencyKey,
        lines: [
          { account: assetAccount, debit: 6n },
          { account: equityAccount, credit: 6n },
        ],
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("rejects unbalanced and one-sided transactions", async () => {
    await expect(
      postTransaction({
        kind: "adjustment",
        idempotencyKey: key("unbalanced"),
        lines: [
          { account: assetAccount, debit: 100n },
          { account: equityAccount, credit: 99n },
        ],
      }),
    ).rejects.toMatchObject({ code: "unbalanced" });

    await expect(
      postTransaction({
        kind: "adjustment",
        idempotencyKey: key("both-sides"),
        lines: [
          { account: assetAccount, debit: 1n, credit: 1n },
          { account: equityAccount, credit: 1n },
        ],
      }),
    ).rejects.toBeInstanceOf(LedgerError);
  });

  it("never lets a liability go negative", async () => {
    await expect(
      postTransaction({
        kind: "adjustment",
        idempotencyKey: key("overdraw-liability"),
        lines: [
          { account: liabilityAccount, debit: 1n },
          { account: equityAccount, credit: 1n },
        ],
      }),
    ).rejects.toMatchObject({ code: "insufficient_funds" });
  });

  it("never lets an asset go negative", async () => {
    await expect(
      postTransaction({
        kind: "adjustment",
        idempotencyKey: key("asset-credit"),
        lines: [
          { account: emptyAssetAccount, credit: 1n },
          { account: equityAccount, debit: 1n },
        ],
      }),
    ).rejects.toMatchObject({ code: "insufficient_funds" });
  });

  it("reports a globally balanced ledger for the test transactions", async () => {
    const report = await ledgerIntegrity();
    expect(report.duplicateKeys).toBe(0);
    expect(report.unbalanced).toEqual([]);
  });
});
