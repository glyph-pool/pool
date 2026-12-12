import { eq, inArray } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../../src/db/client.ts";
import { providerAssignments, providerJobIdentities } from "../../src/jobs/schema.ts";
import { readAdminMiningOverview, readMiningMetrics } from "../../src/mining/admin.ts";
import { jobs, shares } from "../../src/mining/schema.ts";
import { seedShare, uniqueEpochBase } from "../ledger/support.ts";

const userIds: string[] = [];
let epoch: number;
const identities = {
  accepted: `ACCEPTEDIDENTITY${uuidv7().replaceAll("-", "").slice(0, 20)}`,
  pending: `PENDINGIDENTITY${uuidv7().replaceAll("-", "").slice(0, 20)}`,
};

beforeAll(async () => {
  epoch = uniqueEpochBase();
  const acceptedUser = `ops-accepted-${uuidv7()}`;
  const pendingUser = `ops-pending-${uuidv7()}`;
  userIds.push(acceptedUser, pendingUser);

  await seedShare({
    userId: acceptedUser,
    identity: identities.accepted,
    epoch,
    score: 5,
    verdictStatus: "accepted",
  });
  await seedShare({
    userId: pendingUser,
    identity: identities.pending,
    epoch,
    score: 15,
    verdictStatus: "pending",
  });
  await db.insert(providerAssignments).values([
    {
      identity: identities.accepted,
      epoch,
      live: true,
      qualified: true,
      shouldMineFor: true,
      node: "frankfurt-1",
      priority: 0,
      effectiveBcScore: 100,
      updatedAt: new Date(),
    },
    {
      identity: identities.pending,
      epoch,
      live: true,
      qualified: false,
      shouldMineFor: true,
      node: "frankfurt-2",
      priority: 1,
      effectiveBcScore: 200,
      updatedAt: new Date(),
    },
  ]);
});

afterAll(async () => {
  await db
    .delete(providerAssignments)
    .where(inArray(providerAssignments.identity, [identities.accepted, identities.pending]));
  await db.delete(providerJobIdentities).where(inArray(providerJobIdentities.userId, userIds));
  await db.delete(shares).where(inArray(shares.userId, userIds));
  await db.delete(jobs).where(inArray(jobs.userId, userIds));
  await closeDatabase();
});

describe("mining metrics", () => {
  it("counts jobs, shares by status and qualified identities for an epoch", async () => {
    await expect(readMiningMetrics(epoch)).resolves.toEqual({
      epoch,
      jobs: 2,
      shares: 2,
      accepted: 1,
      pending: 1,
      rejected: 0,
      blocked: 0,
      qualifiedIdentities: 1,
    });
  });
});

describe("admin mining overview", () => {
  it("returns progress, per-identity totals and candidate scores without identifiers leaking secrets", async () => {
    const overview = await readAdminMiningOverview(epoch);

    expect(overview.epoch).toBe(epoch);
    expect(overview.progress).toEqual({
      jobs: 2,
      shares: 2,
      accepted: 1,
      pending: 1,
      rejected: 0,
      blocked: 0,
      qualifiedIdentities: 1,
    });
    expect(overview.identities).toHaveLength(2);

    const accepted = overview.identities.find((entry) => entry.identity === identities.accepted);
    const pending = overview.identities.find((entry) => entry.identity === identities.pending);
    expect(accepted).toMatchObject({ epoch, jobs: 1, shares: 1, qualified: 1 });
    expect(pending).toMatchObject({ epoch, jobs: 1, shares: 1, qualified: 0 });
    expect(accepted?.lanes).toHaveLength(1);
    expect(accepted?.lanes[0]).toMatchObject({ lane: 0 });
    expect(accepted?.lanes[0]?.jobId).toEqual(expect.any(String));
    expect(accepted?.minScore).toBe("5");
    expect(pending?.maxScore).toBe("15");

    expect(overview.candidates).toHaveLength(2);
    expect(overview.candidates.map((candidate) => candidate.status).sort()).toEqual([
      "accepted",
      "pending",
    ]);
    const pendingCandidate = overview.candidates.find(
      (candidate) => candidate.status === "pending",
    );
    expect(pendingCandidate?.providerState).toBe("pending");
    expect(pendingCandidate?.score).toBe("15");
    expect(overview.candidates.find((candidate) => candidate.status === "accepted")?.final).toBe(
      true,
    );

    expect(overview.scores.min).toBe("5");
    expect(overview.scores.max).toBe("15");
    expect(Number(overview.scores.average)).toBeGreaterThan(5);
    expect(Number.isNaN(Date.parse(overview.generatedAt))).toBe(false);
  });

  it("defaults to the latest durable epoch when none is requested", async () => {
    const overview = await readAdminMiningOverview(null);
    expect(overview.epoch).toBeGreaterThanOrEqual(epoch);
    expect(Number.isInteger(overview.epoch)).toBe(true);
  });

  it("prefers the job identity mapping and falls back to the provider submission", async () => {
    const userId = `ops-fallback-${uuidv7()}`;
    userIds.push(userId);
    const submittedIdentity = `SUBMITTED${uuidv7().replaceAll("-", "").slice(0, 20)}`;
    const mappedIdentity = `MAPPED${uuidv7().replaceAll("-", "").slice(0, 20)}`;
    const seeded = await seedShare({
      userId,
      identity: submittedIdentity,
      epoch,
      score: 25,
      verdictStatus: "accepted",
    });

    await db
      .update(providerJobIdentities)
      .set({ identity: mappedIdentity })
      .where(eq(providerJobIdentities.jobId, seeded.jobId));
    const mapped = await readAdminMiningOverview(epoch);
    expect(
      mapped.candidates.find((candidate) => candidate.shareId === seeded.shareId)?.identity,
    ).toBe(mappedIdentity);

    await db.delete(providerJobIdentities).where(eq(providerJobIdentities.jobId, seeded.jobId));
    const fallback = await readAdminMiningOverview(epoch);
    expect(
      fallback.candidates.find((candidate) => candidate.shareId === seeded.shareId)?.identity,
    ).toBe(submittedIdentity);
  });
});
