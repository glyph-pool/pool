import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../db/client.ts";
import { ANN_BYTES } from "../protocol/constants.ts";
import { ulid } from "../protocol/ids.ts";
import { jobs, shares, verdicts } from "./schema.ts";
import { miningStore } from "./store.ts";
import type { EpochState, MiningJob } from "./types.ts";

const userIds: string[] = [];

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

function solution(tag: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes[0] = tag;
  return bytes;
}

function epochState(now: number): EpochState {
  return { epoch: 243, phase: "mining", startsAt: now - 1_000, endsAt: now + 3_600_000 };
}

async function seedJob(now: number): Promise<{ userId: string; job: MiningJob }> {
  const userId = uuidv7();
  const job = makeJob(now);
  userIds.push(userId);
  await miningStore.saveJob(job, userId, epochState(now));
  return { userId, job };
}

afterAll(async () => {
  for (const userId of userIds) {
    await db.delete(shares).where(eq(shares.userId, userId));
    await db.delete(jobs).where(eq(jobs.userId, userId));
  }
  await closeDatabase();
});

describe("mining store replay and credit", () => {
  it("replays the newest pending shares oldest first", async () => {
    const now = Date.now();
    const { userId, job } = await seedJob(now);
    const receivedAt = [now - 3_000, now - 2_000, now - 1_000];
    for (const [index, at] of receivedAt.entries()) {
      await miningStore.recordShare({
        userId,
        jobId: job.jobId,
        clientShareId: uuidv7(),
        nonce: BigInt(index),
        solution: solution(index + 10),
        receivedAt: new Date(at),
        verdict: { status: "accepted", final: false, score: 100n, shift: 0 },
      });
    }

    // Pending shares are replayed regardless of the window, and the cap keeps
    // the newest entries, delivered oldest first.
    const replayed = await miningStore.replayVerdicts(userId, new Date(now + 60_000), 2);
    expect(replayed.map((share) => share.receivedAt.getTime())).toEqual([now - 2_000, now - 1_000]);
    expect(replayed.map((share) => share.final)).toEqual([false, false]);
  });

  it("credits only the newest provider verdict revision per share", async () => {
    const now = Date.now();
    const { userId, job } = await seedJob(now);
    const share = await miningStore.recordShare({
      userId,
      jobId: job.jobId,
      clientShareId: uuidv7(),
      nonce: 1n,
      solution: solution(20),
      receivedAt: new Date(now),
      verdict: { status: "accepted", final: false, score: 100n, shift: 0 },
    });

    await db.insert(verdicts).values([
      {
        shareId: share.id,
        stage: "provider",
        status: "accepted",
        final: true,
        score: "100",
        shift: 1,
        credit: "10",
        revision: 1,
      },
      {
        shareId: share.id,
        stage: "provider",
        status: "accepted",
        final: true,
        score: "100",
        shift: 2,
        credit: "20",
        revision: 2,
      },
    ]);

    await expect(miningStore.creditSnapshot(userId, job.epoch)).resolves.toEqual({
      epoch: job.epoch,
      acceptedShares: 1,
      creditedScore: 20n,
      pendingScore: 0n,
      creditedShift: 2,
    });
  });
});
