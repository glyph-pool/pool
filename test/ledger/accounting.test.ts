import { eq, inArray } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../../src/db/client.ts";
import { providerSubmissions } from "../../src/jobs/schema.ts";
import {
  BPP9000_WINDOW_WIDTH,
  formatUnits,
  LedgerValidationError,
} from "../../src/ledger/money.ts";
import { accountBalance, ledgerIntegrity } from "../../src/ledger/posting.ts";
import { shareCreditBatches, shareCredits } from "../../src/ledger/schema.ts";
import {
  type Actor,
  creditConfirmedShares,
  distributeEpoch,
  importSettlement,
  listUserCredits,
  setIdentityBinding,
  setMode,
} from "../../src/ledger/service.ts";
import { shares, verdicts } from "../../src/mining/schema.ts";
import {
  cleanupLedgerData,
  createLedgerUser,
  deleteLedgerUsers,
  seedShare,
  uniqueEpochBase,
} from "./support.ts";

const admin: Actor = { type: "admin", id: "ledger-test-admin" };
const userIds: string[] = [];
const epochs: number[] = [];
const suffix = uuidv7().replaceAll("-", "");

function track(userId: string): string {
  userIds.push(userId);
  return userId;
}

function epoch(): number {
  const value = uniqueEpochBase();
  epochs.push(value);
  return value;
}

afterAll(async () => {
  await cleanupLedgerData({ userIds, epochs });
  await deleteLedgerUsers(userIds);
  await closeDatabase();
});

describe("confirmed share credit", () => {
  it("credits only provider-final accepted shares and is idempotent", async () => {
    const user = track(await createLedgerUser());
    const workEpoch = epoch();
    const identity = `solo-${suffix}-1`;
    const accepted = await seedShare({
      userId: user,
      identity,
      epoch: workEpoch,
      score: 1000n,
      shift: 2,
    });
    const pending = await seedShare({
      userId: user,
      identity,
      epoch: workEpoch,
      score: 10n,
      verdictStatus: "pending",
      verdictFinal: false,
    });
    const retracted = await seedShare({
      userId: user,
      identity,
      epoch: workEpoch,
      score: 20n,
      verdictStatus: "stale",
      verdictFinal: true,
    });

    const batch = await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-1`,
        shares: [{ shareId: accepted.shareId, shift: 2 }],
      },
      admin,
    );
    expect(batch.shareCount).toBe(1);
    expect(batch.creditedCount).toBe(1);

    const credits = await listUserCredits(user, { workEpoch });
    expect(credits).toHaveLength(1);
    expect(credits[0]?.shareId).toBe(accepted.shareId);
    expect(credits[0]?.providerScore).toBe(1000n);
    expect(credits[0]?.weight).toBe((8760n - 1000n + 1n) * 9n);
    expect(credits[0]?.mode).toBe("pplns");
    expect(credits[0]?.formula).toBe("bpp9000_progress_v2");

    const stored = await db
      .select({ shareId: shareCredits.shareId })
      .from(shareCredits)
      .where(inArray(shareCredits.shareId, [accepted.shareId, pending.shareId, retracted.shareId]));
    expect(stored.map((row) => row.shareId)).toEqual([accepted.shareId]);

    const replay = await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-1`,
        shares: [{ shareId: accepted.shareId, shift: 2 }],
      },
      admin,
    );
    expect(replay.batchId).toBe(batch.batchId);
    expect(replay.creditedCount).toBe(1);

    const batches = await db
      .select({ id: shareCreditBatches.id })
      .from(shareCreditBatches)
      .where(inArray(shareCreditBatches.id, [batch.batchId]));
    expect(batches).toHaveLength(1);
  });

  it("refuses onchain evidence without a commit proof and refuses changed evidence", async () => {
    const user = track(await createLedgerUser());
    const workEpoch = epoch();
    const identity = `solo-${suffix}-2`;
    const first = await seedShare({ userId: user, identity, epoch: workEpoch, score: 500n });
    const evidenceRef = `recon-${suffix}-2`;
    await creditConfirmedShares(
      { workEpoch, evidence: "epoch_close", evidenceRef, shares: [{ shareId: first.shareId }] },
      admin,
    );

    await expect(
      creditConfirmedShares(
        { workEpoch, evidence: "onchain", evidenceRef: `onchain-${suffix}-a` },
        admin,
      ),
    ).rejects.toBeInstanceOf(LedgerValidationError);

    await expect(
      creditConfirmedShares(
        {
          workEpoch,
          evidence: "onchain",
          evidenceRef: `onchain-${suffix}-b`,
          shares: [{ shareId: first.shareId, shift: 1 }],
        },
        admin,
      ),
    ).rejects.toBeInstanceOf(LedgerValidationError);

    const onchain = await creditConfirmedShares(
      {
        workEpoch,
        evidence: "onchain",
        evidenceRef: `onchain-${suffix}-c`,
        shares: [{ shareId: first.shareId, shift: 1, onchainTick: 777, onchainIndex: 3 }],
      },
      admin,
    );
    expect(onchain.creditedCount).toBe(0);
    const credits = await listUserCredits(user, { workEpoch });
    expect(credits).toHaveLength(1);
    expect(credits[0]?.evidence).toBe("epoch_close");

    const second = await seedShare({ userId: user, identity, epoch: workEpoch, score: 600n });
    await expect(
      creditConfirmedShares(
        {
          workEpoch,
          evidence: "epoch_close",
          evidenceRef,
          shares: [{ shareId: first.shareId }, { shareId: second.shareId }],
        },
        admin,
      ),
    ).rejects.toMatchObject({ code: "evidence_conflict" });
  });

  it("refuses an epoch with no provider-final accepted share", async () => {
    const user = track(await createLedgerUser());
    const workEpoch = epoch();
    await seedShare({
      userId: user,
      identity: `solo-${suffix}-3`,
      epoch: workEpoch,
      score: 10n,
      verdictStatus: "pending",
      verdictFinal: false,
    });
    await expect(
      creditConfirmedShares(
        { workEpoch, evidence: "epoch_close", evidenceRef: `recon-${suffix}-3` },
        admin,
      ),
    ).rejects.toMatchObject({ code: "no_final_shares" });
  });
});

describe("solo settlement and distribution", () => {
  it("pays identity revenue to the bound solo user minus the fee", async () => {
    const user = track(await createLedgerUser());
    const workEpoch = epoch();
    const revenueEpoch = workEpoch + 1;
    const identity = `solo-${suffix}-4`;

    await setMode({ subjectType: "user", subjectId: user, mode: "solo" }, admin);
    await setIdentityBinding({ identity, userId: user }, admin);
    const share = await seedShare({
      userId: user,
      identity,
      epoch: workEpoch,
      score: 1000n,
      shift: 2,
    });
    await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-4`,
        shares: [{ shareId: share.shareId, shift: 2 }],
      },
      admin,
    );

    const settlement = await importSettlement(
      {
        revenueEpoch,
        workEpoch,
        scope: "identity",
        identity,
        amount: "1000",
        source: "provider-statement",
        reference: `stmt-${suffix}-4`,
        feeBps: 100,
      },
      admin,
    );
    expect(settlement.amount).toBe(1000n);
    expect(await accountBalance(`income:epoch:${revenueEpoch}`)).toBe(1000n);

    const replay = await importSettlement(
      {
        revenueEpoch,
        workEpoch,
        scope: "identity",
        identity,
        amount: "1000",
        source: "provider-statement",
        reference: `stmt-${suffix}-4`,
        feeBps: 100,
      },
      admin,
    );
    expect(replay.id).toBe(settlement.id);
    expect(await accountBalance(`income:epoch:${revenueEpoch}`)).toBe(1000n);

    await expect(
      importSettlement(
        {
          revenueEpoch,
          workEpoch,
          scope: "identity",
          identity,
          amount: "999",
          source: "provider-statement",
          reference: `stmt-${suffix}-4`,
          feeBps: 100,
        },
        admin,
      ),
    ).rejects.toMatchObject({ code: "settlement_conflict" });

    const distribution = await distributeEpoch(revenueEpoch, admin);
    expect(distribution.gross).toBe(1000n);
    expect(distribution.fee).toBe(10n);
    expect(distribution.net).toBe(990n);
    expect(distribution.unallocated).toBe(0n);
    expect(distribution.allocations).toEqual([
      {
        userId: user,
        mode: "solo",
        weight: (BPP9000_WINDOW_WIDTH - 1000n + 1n) * 9n,
        grossAmount: 1000n,
        feeAmount: 10n,
        netAmount: 990n,
      },
    ]);
    expect(await accountBalance(`liability:miner:${user}:payable`)).toBe(990n);
    expect(await accountBalance(`income:epoch:${revenueEpoch}`)).toBe(0n);
    expect(await accountBalance("income:fee")).toBeGreaterThanOrEqual(10n);

    const replayDistribution = await distributeEpoch(revenueEpoch, admin);
    expect(replayDistribution.ledgerTxnId).toBe(distribution.ledgerTxnId);
    expect(replayDistribution.allocations).toEqual(distribution.allocations);
    expect(await accountBalance(`liability:miner:${user}:payable`)).toBe(990n);

    const report = await ledgerIntegrity();
    expect(report.unbalanced).toEqual([]);
  });
});

describe("PPLNS distribution", () => {
  it("splits an epoch total by frozen weights with largest remainders", async () => {
    const workEpoch = epoch();
    const revenueEpoch = workEpoch + 1;
    const userA = `ledger-a-${suffix}`;
    const userB = `ledger-b-${suffix}`;
    const identityA = `pool-${suffix}-a`;
    const identityB = `pool-${suffix}-b`;

    const shareA = await seedShare({
      userId: userA,
      identity: identityA,
      epoch: workEpoch,
      score: BPP9000_WINDOW_WIDTH,
      shift: 0,
    });
    const shareB = await seedShare({
      userId: userB,
      identity: identityB,
      epoch: workEpoch,
      score: BPP9000_WINDOW_WIDTH,
      shift: 1,
    });
    await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-5`,
        shares: [
          { shareId: shareA.shareId, shift: 0 },
          { shareId: shareB.shareId, shift: 1 },
        ],
      },
      admin,
    );
    const creditsA = await listUserCredits(userA, { workEpoch });
    const creditsB = await listUserCredits(userB, { workEpoch });
    expect(creditsA[0]?.weight).toBe(1n);
    expect(creditsB[0]?.weight).toBe(5n);

    await importSettlement(
      {
        revenueEpoch,
        workEpoch,
        scope: "epoch",
        amount: "100",
        source: "provider-statement",
        reference: `stmt-${suffix}-5`,
      },
      admin,
    );
    const distribution = await distributeEpoch(revenueEpoch, admin);
    const byUser = new Map(distribution.allocations.map((row) => [row.userId, row]));
    expect(byUser.get(userA)?.netAmount).toBe(16n);
    expect(byUser.get(userB)?.netAmount).toBe(78n);
    expect(distribution.unallocated).toBe(0n);
    const total = distribution.allocations.reduce((sum, row) => sum + row.netAmount, 0n);
    expect(total).toBe(94n);
  });

  it("breaks remainder ties by ascending user id", async () => {
    const workEpoch = epoch();
    const revenueEpoch = workEpoch + 1;
    const smaller = `ledger-0-${suffix}`;
    const larger = `ledger-1-${suffix}`;
    const shares = await Promise.all([
      seedShare({
        userId: smaller,
        identity: `tie-${suffix}-a`,
        epoch: workEpoch,
        score: BPP9000_WINDOW_WIDTH,
      }),
      seedShare({
        userId: larger,
        identity: `tie-${suffix}-b`,
        epoch: workEpoch,
        score: BPP9000_WINDOW_WIDTH,
      }),
    ]);
    await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-6`,
        shares: shares.map((share) => ({ shareId: share.shareId })),
      },
      admin,
    );
    await importSettlement(
      {
        revenueEpoch,
        workEpoch,
        scope: "epoch",
        amount: "1",
        source: "provider-statement",
        reference: `stmt-${suffix}-6`,
      },
      admin,
    );
    const distribution = await distributeEpoch(revenueEpoch, admin);
    expect(distribution.allocations).toEqual([
      {
        userId: smaller,
        mode: "pplns",
        weight: 1n,
        grossAmount: 1n,
        feeAmount: 0n,
        netAmount: 1n,
      },
      {
        userId: larger,
        mode: "pplns",
        weight: 1n,
        grossAmount: 0n,
        feeAmount: 0n,
        netAmount: 0n,
      },
    ]);
  });

  it("routes zero-weight pool revenue to treasury without losing units", async () => {
    const workEpoch = epoch();
    const revenueEpoch = workEpoch + 1;
    const soloUser = track(await createLedgerUser());
    const identity = `solo-${suffix}-7`;
    await setMode({ subjectType: "user", subjectId: soloUser, mode: "solo" }, admin);
    await setIdentityBinding({ identity, userId: soloUser }, admin);
    const share = await seedShare({
      userId: soloUser,
      identity,
      epoch: workEpoch,
      score: 100n,
    });
    await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-7`,
        shares: [{ shareId: share.shareId }],
      },
      admin,
    );
    const treasuryBefore = await accountBalance("equity:treasury");
    await importSettlement(
      {
        revenueEpoch,
        workEpoch,
        scope: "epoch",
        amount: "50",
        source: "provider-statement",
        reference: `stmt-${suffix}-7`,
      },
      admin,
    );
    const distribution = await distributeEpoch(revenueEpoch, admin);
    expect(distribution.allocations).toEqual([]);
    expect(distribution.unallocated).toBe(47n);
    expect(await accountBalance("equity:treasury")).toBe(treasuryBefore + 47n);
    expect(distribution.allocations.map((row) => formatUnits(row.netAmount))).toEqual([]);
  });
});

describe("epoch-close reconciliation of accepted-uncommitted shares", () => {
  it("only finalizes a provider-accepted uncommitted share when explicitly reconciled", async () => {
    const user = track(await createLedgerUser());
    const workEpoch = epoch();
    const revenueEpoch = workEpoch + 1;
    const identity = `recon-${suffix}-uncommitted`;
    const uncommitted = await seedShare({
      userId: user,
      identity,
      epoch: workEpoch,
      score: 900n,
      shift: 1,
      uncommitted: true,
    });
    const pending = await seedShare({
      userId: user,
      identity: `${identity}-pending`,
      epoch: workEpoch,
      score: 5n,
      verdictStatus: "pending",
      verdictFinal: false,
    });

    // A plain epoch-close batch must not credit provisional work.
    await expect(
      creditConfirmedShares(
        { workEpoch, evidence: "epoch_close", evidenceRef: `recon-${suffix}-u0` },
        admin,
      ),
    ).rejects.toMatchObject({ code: "no_final_shares" });

    // Reconciliation is opt-in and needs an explicit per-share list.
    await expect(
      creditConfirmedShares(
        {
          workEpoch,
          evidence: "epoch_close",
          evidenceRef: `recon-${suffix}-u1`,
          reconcileUncommitted: true,
        },
        admin,
      ),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    await expect(
      creditConfirmedShares(
        {
          workEpoch,
          evidence: "onchain",
          evidenceRef: `onchain-${suffix}-u`,
          reconcileUncommitted: true,
          shares: [{ shareId: uncommitted.shareId, onchainTick: 1, onchainIndex: 1 }],
        },
        admin,
      ),
    ).rejects.toBeInstanceOf(LedgerValidationError);

    // A provider-pending share is not provider-accepted and cannot be reconciled.
    await expect(
      creditConfirmedShares(
        {
          workEpoch,
          evidence: "epoch_close",
          evidenceRef: `recon-${suffix}-u2`,
          reconcileUncommitted: true,
          shares: [{ shareId: pending.shareId }],
        },
        admin,
      ),
    ).rejects.toMatchObject({ code: "share_not_final" });

    const evidenceRef = `recon-${suffix}-u3`;
    const batch = await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef,
        reconcileUncommitted: true,
        shares: [{ shareId: uncommitted.shareId, shift: 1 }],
      },
      admin,
    );
    expect(batch).toMatchObject({ shareCount: 1, creditedCount: 1 });

    const credits = await listUserCredits(user, { workEpoch });
    expect(credits).toHaveLength(1);
    expect(credits[0]).toMatchObject({
      shareId: uncommitted.shareId,
      providerScore: 900n,
      providerShift: 1,
      weight: (BPP9000_WINDOW_WIDTH - 900n + 1n) * 5n,
      evidence: "epoch_close",
    });

    const shareRows = await db
      .select({ final: shares.final, status: shares.status })
      .from(shares)
      .where(eq(shares.id, uncommitted.shareId));
    expect(shareRows[0]).toEqual({ final: true, status: "accepted" });
    const providerVerdicts = await db
      .select()
      .from(verdicts)
      .where(eq(verdicts.shareId, uncommitted.shareId));
    expect(providerVerdicts).toHaveLength(1);
    expect(providerVerdicts[0]).toMatchObject({
      stage: "provider",
      status: "accepted",
      final: true,
      providerReference: uncommitted.providerReference,
      providerStatus: "accepted",
    });
    const journals = await db
      .select({
        state: providerSubmissions.state,
        providerVerdict: providerSubmissions.providerVerdict,
        providerScore: providerSubmissions.providerScore,
      })
      .from(providerSubmissions)
      .where(eq(providerSubmissions.shareId, uncommitted.shareId));
    expect(journals[0]).toMatchObject({
      state: "accepted",
      providerVerdict: "epoch_close_reconciled",
      providerScore: "900",
    });

    const replay = await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef,
        reconcileUncommitted: true,
        shares: [{ shareId: uncommitted.shareId, shift: 1 }],
      },
      admin,
    );
    expect(replay.batchId).toBe(batch.batchId);
    expect(replay.creditedCount).toBe(1);
    expect(await listUserCredits(user, { workEpoch })).toHaveLength(1);

    // Reconciled work is payable at the next revenue epoch.
    await importSettlement(
      {
        revenueEpoch,
        workEpoch,
        scope: "epoch",
        amount: "100",
        source: "provider-statement",
        reference: `stmt-${suffix}-u`,
      },
      admin,
    );
    const distribution = await distributeEpoch(revenueEpoch, admin);
    expect(distribution.allocations).toEqual([
      {
        userId: user,
        mode: "pplns",
        weight: (BPP9000_WINDOW_WIDTH - 900n + 1n) * 5n,
        grossAmount: 94n,
        feeAmount: 0n,
        netAmount: 94n,
      },
    ]);
    expect(await accountBalance(`liability:miner:${user}:payable`)).toBe(94n);
  });
});

describe("share accounting cardinality", () => {
  it("credits zero, one, and many shares without dropping or duplicating weight", async () => {
    const user = track(await createLedgerUser());

    const zeroEpoch = epoch();
    await seedShare({
      userId: user,
      identity: `cardinality-${suffix}-zero`,
      epoch: zeroEpoch,
      score: 10n,
      verdictStatus: "pending",
      verdictFinal: false,
    });
    await expect(
      creditConfirmedShares(
        { workEpoch: zeroEpoch, evidence: "epoch_close", evidenceRef: `recon-${suffix}-z` },
        admin,
      ),
    ).rejects.toMatchObject({ code: "no_final_shares" });

    const oneEpoch = epoch();
    const one = await seedShare({
      userId: user,
      identity: `cardinality-${suffix}-one`,
      epoch: oneEpoch,
      score: 1_000n,
      shift: 2,
    });
    const oneBatch = await creditConfirmedShares(
      {
        workEpoch: oneEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-o`,
        shares: [{ shareId: one.shareId }],
      },
      admin,
    );
    expect(oneBatch).toMatchObject({ shareCount: 1, creditedCount: 1 });
    const oneCredits = await listUserCredits(user, { workEpoch: oneEpoch });
    expect(oneCredits).toHaveLength(1);
    expect(oneCredits[0]?.weight).toBe((BPP9000_WINDOW_WIDTH - 1_000n + 1n) * 9n);

    const manyEpoch = epoch();
    const manyInputs = [
      { score: 100n, shift: 0 },
      { score: 2_000n, shift: 1 },
      { score: 8_700n, shift: 5 },
    ];
    const many = await Promise.all(
      manyInputs.map(
        async (input, index) =>
          await seedShare({
            userId: user,
            identity: `cardinality-${suffix}-many-${index}`,
            epoch: manyEpoch,
            score: input.score,
            shift: input.shift,
          }),
      ),
    );
    const manyBatch = await creditConfirmedShares(
      {
        workEpoch: manyEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-m`,
        shares: many.map((share) => ({ shareId: share.shareId })),
      },
      admin,
    );
    expect(manyBatch).toMatchObject({ shareCount: 3, creditedCount: 3 });
    const manyCredits = await listUserCredits(user, { workEpoch: manyEpoch });
    expect(manyCredits).toHaveLength(3);
    const expectedWeight = manyInputs.reduce(
      (sum, input) =>
        sum +
        (BPP9000_WINDOW_WIDTH - input.score + 1n) * (1n + BigInt(input.shift) * 4n),
      0n,
    );
    expect(manyCredits.reduce((sum, credit) => sum + credit.weight, 0n)).toBe(expectedWeight);

    const replay = await creditConfirmedShares(
      {
        workEpoch: manyEpoch,
        evidence: "epoch_close",
        evidenceRef: `recon-${suffix}-m`,
        shares: many.map((share) => ({ shareId: share.shareId })),
      },
      admin,
    );
    expect(replay.batchId).toBe(manyBatch.batchId);
    expect(replay.creditedCount).toBe(3);
    expect(await listUserCredits(user, { workEpoch: manyEpoch })).toHaveLength(3);
  });
});
