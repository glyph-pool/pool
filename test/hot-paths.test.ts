import { inArray } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../src/db/client.ts";
import { PostgresAssignmentLeaseStore } from "../src/jobs/leases.ts";
import { providerIdentityLeases } from "../src/jobs/schema.ts";
import { BPP9000_WINDOW_WIDTH } from "../src/ledger/money.ts";
import { ledgerTransactions, payoutRequests } from "../src/ledger/schema.ts";
import {
  creditConfirmedShares,
  distributeEpoch,
  importSettlement,
  userBalance,
} from "../src/ledger/service.ts";
import { jobs, verdicts } from "../src/mining/schema.ts";
import { PostgresMiningStore } from "../src/mining/store.ts";
import type { EpochState, MiningJob } from "../src/mining/types.ts";
import { ANN_BYTES } from "../src/protocol/constants.ts";
import { ulid } from "../src/protocol/ids.ts";
import { instrumentDatabase } from "./db/instrument.ts";
import {
  cleanupLedgerData,
  createLedgerUser,
  deleteLedgerUsers,
  seedShare,
  uniqueEpochBase,
} from "./ledger/support.ts";

const admin = { type: "admin" as const, id: "hot-path-admin" };
const userIds: string[] = [];
const jobIds: string[] = [];
const epochs: number[] = [];
const leaseIdentities: string[] = [];

function epoch(): number {
  const value = uniqueEpochBase();
  epochs.push(value);
  return value;
}

function trackedUser(): string {
  const userId = `hot-user-${uuidv7()}`;
  userIds.push(userId);
  return userId;
}

function makeJob(now: number): MiningJob {
  return {
    jobId: ulid(now),
    epoch: 243,
    issuedAt: now,
    deadline: now + 60_000,
    anchor: { tick: 93_225_924, digest: new Uint8Array(32).fill(7) },
    seed: new Uint8Array(32).fill(9),
    parent: {
      tick: 93_225_923,
      index: 4,
      score: 900n,
      shift: 0,
      ann: new Uint8Array(ANN_BYTES).fill(3),
    },
    task: {
      topologyHash: new Uint8Array(32).fill(1),
      dataHash: new Uint8Array(32).fill(2),
      artifactUrl: "https://artifacts.example/gpp/v1/task.bin",
      artifactSha256: new Uint8Array(32).fill(4),
      sizeBytes: 1_024,
    },
    thresholds: { pool: 4_350n, network: 1_000_000n },
    nonce: { min: 0n, max: 255n },
    algorithm: { id: "bpp9000", version: "1.0.0" },
  };
}

function epochState(now: number): EpochState {
  return { epoch: 243, phase: "mining", startsAt: now - 1_000, endsAt: now + 3_600_000 };
}

afterAll(async () => {
  await cleanupLedgerData({ userIds, epochs });
  await deleteLedgerUsers(userIds);
  if (jobIds.length > 0) await db.delete(jobs).where(inArray(jobs.id, jobIds));
  if (leaseIdentities.length > 0) {
    await db
      .delete(providerIdentityLeases)
      .where(inArray(providerIdentityLeases.identity, leaseIdentities));
  }
  await closeDatabase();
});

describe("hot-path round-trip budgets", () => {
  it("acquires or refreshes an identity lease in one statement", async () => {
    const recorder = instrumentDatabase();
    const identity = `hot-lease-${uuidv7()}`;
    leaseIdentities.push(identity);
    const store = new PostgresAssignmentLeaseStore(recorder.db);
    const request = (rigId: string, now: number) => ({
      identity,
      epoch: 900_001,
      rigId,
      userId: `user-${rigId}`,
      now,
      ttlMs: 60_000,
    });
    try {
      recorder.reset();
      await expect(store.acquire(request("rig-a", 1_000_000))).resolves.toBe(true);
      expect(recorder.statements).toHaveLength(1);

      // Refreshing the owner and refusing a competing rig are the same single
      // upsert, not delete + update + insert.
      recorder.reset();
      await expect(store.acquire(request("rig-a", 1_010_000))).resolves.toBe(true);
      expect(recorder.statements).toHaveLength(1);

      recorder.reset();
      await expect(store.acquire(request("rig-b", 1_010_000))).resolves.toBe(false);
      expect(recorder.statements).toHaveLength(1);
    } finally {
      await recorder.close();
    }
  });

  it("persists a new job in one statement without a read-back", async () => {
    const recorder = instrumentDatabase();
    const userId = trackedUser();
    const now = 2_000_000;
    const job = makeJob(now);
    jobIds.push(job.jobId);
    try {
      recorder.reset();
      await new PostgresMiningStore(recorder.db).saveJob(job, userId, epochState(now));
      expect(recorder.count('insert into "jobs"')).toBe(1);
      expect(recorder.statements).toHaveLength(1);
    } finally {
      await recorder.close();
    }
  });

  it("credits a whole batch with one share_credits statement", async () => {
    const recorder = instrumentDatabase();
    const user = trackedUser();
    const workEpoch = epoch();
    const shares = [];
    for (let index = 0; index < 30; index += 1) {
      shares.push(
        await seedShare({
          userId: user,
          identity: `hot-credit-${uuidv7()}`,
          epoch: workEpoch,
          score: 1_000n,
          shift: 1,
        }),
      );
    }
    try {
      recorder.reset();
      const result = await creditConfirmedShares(
        {
          workEpoch,
          evidence: "epoch_close",
          evidenceRef: `hot-recon-${uuidv7()}`,
        },
        admin,
        recorder.db,
      );
      expect(result.shareCount).toBe(30);
      expect(result.creditedCount).toBe(30);
      expect(recorder.count('insert into "share_credits"')).toBe(1);
    } finally {
      await recorder.close();
    }
  });

  it("writes every epoch allocation with one epoch_allocations statement", async () => {
    const recorder = instrumentDatabase();
    const workEpoch = epoch();
    const revenueEpoch = workEpoch + 1;
    epochs.push(revenueEpoch);
    const shares = [];
    for (let index = 0; index < 30; index += 1) {
      const userId = trackedUser();
      shares.push(
        await seedShare({
          userId,
          identity: `hot-alloc-${uuidv7()}`,
          epoch: workEpoch,
          score: 1_000n,
          shift: 0,
        }),
      );
    }
    await creditConfirmedShares(
      {
        workEpoch,
        evidence: "epoch_close",
        evidenceRef: `hot-alloc-recon-${uuidv7()}`,
      },
      admin,
    );
    await importSettlement(
      {
        revenueEpoch,
        workEpoch,
        scope: "epoch",
        amount: (BPP9000_WINDOW_WIDTH * 1_000n).toString(),
        source: "provider-statement",
        reference: `hot-alloc-stmt-${uuidv7()}`,
      },
      admin,
    );
    try {
      recorder.reset();
      const distribution = await distributeEpoch(revenueEpoch, admin, recorder.db);
      expect(distribution.allocations).toHaveLength(30);
      expect(recorder.count('insert into "epoch_allocations"')).toBe(1);
    } finally {
      await recorder.close();
    }
  });

  it("sums payout totals in one statement instead of reading every row", async () => {
    const recorder = instrumentDatabase();
    const user = await createLedgerUser();
    userIds.push(user);
    const transactionId = uuidv7();
    await db.insert(ledgerTransactions).values({
      id: transactionId,
      kind: "adjustment",
      idempotencyKey: `hot-balance-${uuidv7()}`,
      requestHash: "hot-path-test",
      refType: "user",
      refId: user,
      entryCount: 0,
      total: "0",
    });
    const statuses = [
      ...Array.from({ length: 20 }, () => "requested" as const),
      ...Array.from({ length: 10 }, () => "approved" as const),
      ...Array.from({ length: 20 }, () => "paid" as const),
    ];
    await db.insert(payoutRequests).values(
      statuses.map((status) => ({
        userId: user,
        amount: "1",
        address: "A".repeat(60),
        status,
        idempotencyKey: `hot-payout-${uuidv7()}`,
        reserveTxnId: transactionId,
      })),
    );
    try {
      recorder.reset();
      const balance = await userBalance(user, recorder.db);
      expect(balance.reserved).toBe(30n);
      expect(balance.paid).toBe(20n);
      // One ledger balance aggregate plus one payout aggregate, independent of
      // how many payout rows exist.
      expect(recorder.statements).toHaveLength(2);
    } finally {
      await recorder.close();
    }
  });

  it("computes the credit snapshot from the database in one statement", async () => {
    const recorder = instrumentDatabase();
    const user = trackedUser();
    const workEpoch = epoch();
    const shares = [];
    for (let index = 0; index < 20; index += 1) {
      shares.push(
        await seedShare({
          userId: user,
          identity: `hot-snapshot-${uuidv7()}`,
          epoch: workEpoch,
          score: 1_000n,
          shift: 1,
        }),
      );
    }
    const rejected = shares[19];
    if (!rejected) throw new Error("expected a seeded share");
    // A newer revision supersedes the accepted one for this share; the snapshot
    // must ignore the older revision's credit.
    await db.insert(verdicts).values({
      shareId: rejected.shareId,
      stage: "provider",
      status: "rejected",
      final: true,
      score: "1000",
      shift: 1,
      credit: "1000",
      revision: 2,
    });
    try {
      recorder.reset();
      const snapshot = await new PostgresMiningStore(recorder.db).creditSnapshot(user, workEpoch);
      expect(snapshot.acceptedShares).toBe(19);
      expect(snapshot.creditedScore).toBe(19_000n);
      expect(snapshot.creditedShift).toBe(19);
      expect(recorder.statements).toHaveLength(1);
    } finally {
      await recorder.close();
    }
  });
});
