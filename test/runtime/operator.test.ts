import { eq, inArray } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../../src/db/client.ts";
import { user } from "../../src/db/schema.ts";
import { providerJobIdentities, providerSubmissions } from "../../src/jobs/schema.ts";
import { jobs, shares, verdicts } from "../../src/mining/schema.ts";
import { createRig } from "../../src/rigs/index.ts";
import { readOperatorStatus } from "../../src/runtime/operator.ts";
import { createLedgerUser, seedShare, uniqueEpochBase } from "../ledger/support.ts";

let userId: string;
let rigId: string;
let rigToken: string;
let epoch: number;
let older: { shareId: string; jobId: string };
let latest: { shareId: string; jobId: string };

beforeAll(async () => {
  userId = await createLedgerUser();
  const issued = await createRig(userId, "diag-rig");
  rigId = issued.rig.id;
  rigToken = issued.token;
  epoch = uniqueEpochBase();

  older = await seedShare({
    userId,
    identity: `DIAGOLD${uuidv7().replaceAll("-", "").slice(0, 18)}`,
    rigId,
    epoch,
    score: 10,
    verdictStatus: "rejected",
    verdictFinal: true,
  });
  await db
    .update(jobs)
    .set({
      issuedAt: new Date(Date.now() - 60_000),
      cancelledAt: new Date(),
      cancelReason: "expired",
    })
    .where(eq(jobs.id, older.jobId));
  await db
    .update(verdicts)
    .set({ reasonCode: "SHARE_INVALID" })
    .where(eq(verdicts.shareId, older.shareId));

  latest = await seedShare({
    userId,
    identity: `DIAGNEW${uuidv7().replaceAll("-", "").slice(0, 18)}`,
    rigId,
    epoch,
    score: 20,
    verdictStatus: "stale",
    verdictFinal: true,
  });
  await db
    .update(verdicts)
    .set({ reasonCode: "PROVIDER_STALE" })
    .where(eq(verdicts.shareId, latest.shareId));
  await db
    .update(jobs)
    .set({ cancelledAt: new Date(), cancelReason: "epoch_closed" })
    .where(eq(jobs.id, latest.jobId));
});

afterAll(async () => {
  const shareIds = [older.shareId, latest.shareId];
  await db.delete(providerSubmissions).where(inArray(providerSubmissions.shareId, shareIds));
  await db.delete(verdicts).where(inArray(verdicts.shareId, shareIds));
  await db.delete(shares).where(eq(shares.userId, userId));
  await db.delete(providerJobIdentities).where(eq(providerJobIdentities.userId, userId));
  await db.delete(jobs).where(eq(jobs.userId, userId));
  await db.delete(user).where(eq(user.id, userId));
  await closeDatabase();
});

describe("operator share diagnostics", () => {
  it("reports per-rig status, reasons, latest verdicts, last job and provider submission state", async () => {
    const status = await readOperatorStatus(epoch);
    expect(status.shareDiagnostics.epoch).toBe(epoch);

    const rig = status.shareDiagnostics.rigs.find((entry) => entry.rigId === rigId);
    expect(rig).toBeDefined();
    if (!rig) return;

    expect(rig.rigName).toBe("diag-rig");
    expect(rig.shares).toEqual({
      total: 2,
      byStatus: { rejected: 1, stale: 1 },
    });

    expect(rig.verdictReasons).toEqual(
      expect.arrayContaining([
        {
          stage: "provider",
          status: "rejected",
          reasonCode: "SHARE_INVALID",
          count: 1,
        },
        {
          stage: "provider",
          status: "rejected",
          reasonCode: "PROVIDER_STALE",
          count: 1,
        },
      ]),
    );

    expect(rig.latestVerdicts).toHaveLength(2);
    expect(rig.latestVerdicts.map((verdict) => verdict.shareId).sort()).toEqual(
      [older.shareId, latest.shareId].sort(),
    );
    const staleVerdict = rig.latestVerdicts.find((verdict) => verdict.shareId === latest.shareId);
    expect(staleVerdict).toMatchObject({
      jobId: latest.jobId,
      stage: "provider",
      status: "rejected",
      final: true,
      reasonCode: "PROVIDER_STALE",
    });
    expect(staleVerdict?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(rig.lastJob).toMatchObject({
      jobId: latest.jobId,
      epoch,
      cancelReason: "epoch_closed",
    });
    expect(Date.parse(rig.lastJob?.deadline ?? "")).toBeGreaterThan(Date.now());
    expect(Date.parse(rig.lastJob?.issuedAt ?? "")).not.toBeNaN();

    expect(rig.providerSubmissions.total).toBe(2);
    expect(rig.providerSubmissions.byState).toEqual({ rejected: 1, stale: 1 });
    const submission = rig.providerSubmissions.latest;
    expect(submission).not.toBeNull();
    expect(["rejected", "stale"]).toContain(submission?.state);
    expect(submission?.attempts).toBe(0);
    expect(submission?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("never exposes rig credentials or provider URLs in the diagnostic payload", async () => {
    const status = await readOperatorStatus(epoch);
    const rig = status.shareDiagnostics.rigs.find((entry) => entry.rigId === rigId);
    const serialized = JSON.stringify(rig);
    expect(serialized).not.toContain(rigToken);
    expect(serialized).not.toContain("tokenHash");
    expect(serialized).not.toContain("https://");
  });
});
