import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../../src/db/client.ts";
import { LedgerValidationError } from "../../src/ledger/money.ts";
import { accountBalance, postTransaction } from "../../src/ledger/posting.ts";
import { ledgerEntries, ledgerTransactions, payoutRequests } from "../../src/ledger/schema.ts";
import {
  type Actor,
  approvePayout,
  cancelPayout,
  createPayoutRequest,
  markPayoutPaid,
  setPayoutDestination,
  userBalance,
  verifyPayoutDestination,
} from "../../src/ledger/service.ts";
import { cleanupLedgerData, createLedgerUser, deleteLedgerUsers } from "./support.ts";

const admin: Actor = { type: "admin", id: "ledger-payout-admin" };
const userIds: string[] = [];

afterAll(async () => {
  const txns = await db
    .select({ id: ledgerTransactions.id })
    .from(ledgerTransactions)
    .where(inArray(ledgerTransactions.refId, userIds));
  const txnIds = txns.map((row) => row.id);
  await cleanupLedgerData({ userIds, epochs: [] });
  if (txnIds.length > 0) {
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.txnId, txnIds));
    await db.delete(ledgerTransactions).where(inArray(ledgerTransactions.id, txnIds));
  }
  await deleteLedgerUsers(userIds);
  await closeDatabase();
});

async function fundedUser(amount: bigint): Promise<string> {
  const user = await createLedgerUser();
  userIds.push(user);
  await postTransaction({
    kind: "adjustment",
    idempotencyKey: `test-fund:${user}`,
    refType: "test",
    refId: user,
    lines: [
      { account: "asset:provider-receivable", debit: amount },
      { account: `liability:miner:${user}:payable`, credit: amount },
    ],
  });
  return user;
}

async function verifiedDestination(user: string): Promise<string> {
  const address = "A".repeat(60);
  await setPayoutDestination(user, address, { type: "user", id: user });
  await verifyPayoutDestination(user, admin);
  return address;
}

describe("payout withdrawal lifecycle", () => {
  it("requires a verified Qubic destination and refuses invalid addresses", async () => {
    const user = await fundedUser(100n);
    await expect(
      setPayoutDestination(user, "not-an-address", { type: "user", id: user }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    await setPayoutDestination(user, "A".repeat(60), { type: "user", id: user });

    await expect(
      createPayoutRequest({
        userId: user,
        amount: 10n,
        idempotencyKey: "unverified-1",
        actor: { type: "user", id: user },
      }),
    ).rejects.toMatchObject({ code: "destination_unverified" });

    await verifyPayoutDestination(user, admin);
    await setPayoutDestination(user, `${"A".repeat(59)}B`, { type: "user", id: user });
    await expect(
      createPayoutRequest({
        userId: user,
        amount: 10n,
        idempotencyKey: "unverified-2",
        actor: { type: "user", id: user },
      }),
    ).rejects.toMatchObject({ code: "destination_unverified" });
  });

  it("reserves funds on request, refuses overdraw, and is idempotent", async () => {
    const user = await fundedUser(500n);
    await verifiedDestination(user);

    await expect(
      createPayoutRequest({
        userId: user,
        amount: 600n,
        idempotencyKey: "overdraw",
        actor: { type: "user", id: user },
      }),
    ).rejects.toMatchObject({ code: "insufficient_funds" });

    const first = await createPayoutRequest({
      userId: user,
      amount: 200n,
      idempotencyKey: "wd-1",
      actor: { type: "user", id: user },
    });
    expect(first.created).toBe(true);
    expect(first.payout.status).toBe("requested");

    const replay = await createPayoutRequest({
      userId: user,
      amount: 200n,
      idempotencyKey: "wd-1",
      actor: { type: "user", id: user },
    });
    expect(replay.created).toBe(false);
    expect(replay.payout.id).toBe(first.payout.id);

    await expect(
      createPayoutRequest({
        userId: user,
        amount: 201n,
        idempotencyKey: "wd-1",
        actor: { type: "user", id: user },
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    const balance = await userBalance(user);
    expect(balance.available).toBe(300n);
    expect(balance.reserved).toBe(200n);
    expect(await accountBalance(`liability:payout:${first.payout.id}`)).toBe(200n);
  });

  it("transitions requested -> approved -> paid and never fakes a paid state", async () => {
    const user = await fundedUser(500n);
    await verifiedDestination(user);
    const created = await createPayoutRequest({
      userId: user,
      amount: 200n,
      idempotencyKey: "wd-paid",
      actor: { type: "user", id: user },
    });

    await expect(markPayoutPaid(created.payout.id, "tx-attempt-0001", admin)).rejects.toMatchObject(
      { code: "payout_not_approved" },
    );

    const approved = await approvePayout(created.payout.id, admin);
    expect(approved.status).toBe("approved");

    await expect(markPayoutPaid(created.payout.id, "", admin)).rejects.toBeInstanceOf(
      LedgerValidationError,
    );
    await expect(markPayoutPaid(created.payout.id, "short", admin)).rejects.toBeInstanceOf(
      LedgerValidationError,
    );

    const paid = await markPayoutPaid(created.payout.id, "tx-abc12345", admin);
    expect(paid.status).toBe("paid");
    expect(paid.txReference).toBe("tx-abc12345");

    // The paid row is linked to the exact ledger transaction that settled it.
    const settledRows = await db
      .select({ settleTxnId: payoutRequests.settleTxnId })
      .from(payoutRequests)
      .where(eq(payoutRequests.id, created.payout.id));
    const settleTxnId = settledRows[0]?.settleTxnId;
    expect(settleTxnId).toBeTruthy();
    if (!settleTxnId) throw new Error("paid payout has no settlement transaction");
    const settlementTxns = await db
      .select({ kind: ledgerTransactions.kind, refId: ledgerTransactions.refId })
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.id, settleTxnId));
    expect(settlementTxns[0]).toMatchObject({
      kind: "payout_paid",
      refId: created.payout.id,
    });

    const replay = await markPayoutPaid(created.payout.id, "tx-abc12345", admin);
    expect(replay.status).toBe("paid");
    await expect(markPayoutPaid(created.payout.id, "tx-other9999", admin)).rejects.toMatchObject({
      code: "payout_paid",
    });

    const balance = await userBalance(user);
    expect(balance.available).toBe(300n);
    expect(balance.reserved).toBe(0n);
    expect(balance.paid).toBe(200n);
    expect(await accountBalance(`liability:payout:${created.payout.id}`)).toBe(0n);
    await expect(cancelPayout(created.payout.id, admin)).rejects.toMatchObject({
      code: "payout_paid",
    });
  });

  it("releases reserved funds on cancellation and returns them to payable", async () => {
    const user = await fundedUser(500n);
    await verifiedDestination(user);
    const created = await createPayoutRequest({
      userId: user,
      amount: 250n,
      idempotencyKey: "wd-cancel",
      actor: { type: "user", id: user },
    });
    await approvePayout(created.payout.id, admin);
    const cancelled = await cancelPayout(created.payout.id, admin);
    expect(cancelled.status).toBe("cancelled");

    const balance = await userBalance(user);
    expect(balance.available).toBe(500n);
    expect(balance.reserved).toBe(0n);
    expect(await accountBalance(`liability:payout:${created.payout.id}`)).toBe(0n);

    const replay = await cancelPayout(created.payout.id, admin);
    expect(replay.status).toBe("cancelled");
    expect(await userBalance(user)).toMatchObject({ available: 500n, reserved: 0n });
  });
});
