import { eq, inArray, sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "../db/client.ts";
import { providerJobIdentities, providerSubmissions } from "../jobs/schema.ts";
import { sha256Hex } from "../mining/hash.ts";
import { jobs, shares, taskArtifacts, verdicts } from "../mining/schema.ts";
import { miningStore } from "../mining/store.ts";
import type { EpochState, MiningJob } from "../mining/types.ts";
import { ulid } from "../protocol/ids.ts";
import { runRetention } from "./retention.ts";

const NOW = new Date("2026-12-12T12:00:00.000Z");
const DAY = 86_400_000;
const users: string[] = [];
const artifacts: string[] = [];

function newUser(): string {
  const id = `retention-${crypto.randomUUID()}`;
  users.push(id);
  return id;
}

function epoch(): EpochState {
  return {
    epoch: 243,
    phase: "mining",
    startsAt: NOW.getTime() - DAY,
    endsAt: NOW.getTime() + DAY,
  };
}

function makeJob(parentAnn: Uint8Array | null = new Uint8Array(34_816).fill(3)): MiningJob {
  const now = NOW.getTime();
  return {
    jobId: ulid(NOW.getTime()),
    epoch: 243,
    issuedAt: now - 1_000,
    deadline: now + 60_000,
    anchor: { tick: 93_225_924, digest: new Uint8Array(32).fill(7) },
    seed: new Uint8Array(32).fill(9),
    parent: {
      tick: 93_225_923,
      index: 0,
      score: 0n,
      shift: 0,
      ann: parentAnn ?? new Uint8Array(34_816).fill(3),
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

async function saveJob(job: MiningJob, userId: string): Promise<void> {
  await miningStore.saveJob(job, userId, epoch());
}

async function ageJob(jobId: string, days: number, nullAnn = false): Promise<void> {
  const at = new Date(NOW.getTime() - days * DAY);
  await db
    .update(jobs)
    .set({
      issuedAt: new Date(at.getTime() - 1_000),
      deadlineAt: at,
      createdAt: at,
      ...(nullAnn ? { parentAnn: null } : {}),
    })
    .where(eq(jobs.id, jobId));
}

afterEach(async () => {
  for (const userId of users.splice(0)) {
    await db.execute(
      sql`delete from verdicts where share_id in (select id from shares where user_id = ${userId})`,
    );
    await db.execute(
      sql`delete from provider_submissions where share_id in (select id from shares where user_id = ${userId})`,
    );
    await db.delete(shares).where(eq(shares.userId, userId));
    await db.delete(providerJobIdentities).where(eq(providerJobIdentities.userId, userId));
    await db.delete(jobs).where(eq(jobs.userId, userId));
  }
  if (artifacts.length > 0) {
    await db.delete(taskArtifacts).where(inArray(taskArtifacts.sha256, artifacts.splice(0)));
  }
});

describe("runRetention", () => {
  it("nulls an old ANN, keeps its job, and deletes a job past the retention window", async () => {
    const annUser = newUser();
    const annJob = makeJob();
    await saveJob(annJob, annUser);
    await ageJob(annJob.jobId, 10);

    const oldUser = newUser();
    const oldJob = makeJob();
    await saveJob(oldJob, oldUser);
    await ageJob(oldJob.jobId, 200);

    const result = await runRetention({ now: NOW, batchSize: 100 }, db);
    expect(result.aborted).toBe(false);
    expect(result.parentAnnsNulled).toBeGreaterThanOrEqual(1);

    const kept = await db.select().from(jobs).where(eq(jobs.id, annJob.jobId));
    expect(kept[0]?.parentAnn).toBeNull();
    const removed = await db.select().from(jobs).where(eq(jobs.id, oldJob.jobId));
    expect(removed).toHaveLength(0);
  });

  it("never deletes a job referenced by an accepted share", async () => {
    const userId = newUser();
    const job = makeJob();
    await saveJob(job, userId);
    await ageJob(job.jobId, 200);
    const share = await miningStore.recordShare({
      userId,
      jobId: job.jobId,
      clientShareId: crypto.randomUUID(),
      nonce: 1n,
      solution: new Uint8Array(32).fill(11),
      receivedAt: new Date(NOW.getTime() - 200 * DAY),
      verdict: { status: "accepted", final: true },
    });
    await db
      .update(shares)
      .set({ receivedAt: new Date(NOW.getTime() - 200 * DAY) })
      .where(eq(shares.id, share.id));

    const result = await runRetention({ now: NOW, batchSize: 100 }, db);
    expect(result.aborted).toBe(false);
    expect(await db.select().from(jobs).where(eq(jobs.id, job.jobId))).toHaveLength(1);
    expect(await db.select().from(shares).where(eq(shares.id, share.id))).toHaveLength(1);
  });

  it("deletes non-audit shares and finalized submissions child-first", async () => {
    const userId = newUser();
    const job = makeJob();
    await saveJob(job, userId);
    await ageJob(job.jobId, 200);
    const share = await miningStore.recordShare({
      userId,
      jobId: job.jobId,
      clientShareId: crypto.randomUUID(),
      nonce: 2n,
      solution: new Uint8Array(32).fill(12),
      receivedAt: new Date(NOW.getTime() - 200 * DAY),
      verdict: { status: "rejected", final: true },
    });
    await db
      .update(shares)
      .set({ receivedAt: new Date(NOW.getTime() - 200 * DAY) })
      .where(eq(shares.id, share.id));
    await db.insert(providerSubmissions).values({
      shareId: share.id,
      jobId: job.jobId,
      identity: "A".repeat(60),
      epoch: 243,
      solutionHash: new Uint8Array(32).fill(13),
      idempotencyKey: crypto.randomUUID(),
      state: "rejected",
      finalizedAt: new Date(NOW.getTime() - 200 * DAY),
    });

    const result = await runRetention({ now: NOW, batchSize: 100 }, db);
    expect(result.aborted).toBe(false);
    expect(result.deleted.shares).toBeGreaterThanOrEqual(1);
    expect(result.deleted.verdicts).toBeGreaterThanOrEqual(1);
    expect(result.deleted.providerSubmissions).toBeGreaterThanOrEqual(1);
    expect(await db.select().from(jobs).where(eq(jobs.id, job.jobId))).toHaveLength(0);
    expect(await db.select().from(shares).where(eq(shares.id, share.id))).toHaveLength(0);
    expect(await db.select().from(verdicts).where(eq(verdicts.shareId, share.id))).toHaveLength(0);
  });

  it("dry-run reports candidates without deleting and keeps referenced artifacts", async () => {
    const userId = newUser();
    const job = makeJob();
    await saveJob(job, userId);
    await ageJob(job.jobId, 200);

    const referencedContent = new Uint8Array(16).fill(1);
    const referencedSha = sha256Hex(referencedContent);
    const orphanContent = new Uint8Array(16).fill(2);
    const orphanSha = sha256Hex(orphanContent);
    artifacts.push(referencedSha, orphanSha);
    const oldArtifactAt = new Date(NOW.getTime() - 10 * DAY);
    await db.insert(taskArtifacts).values([
      {
        sha256: referencedSha,
        sizeBytes: referencedContent.byteLength,
        content: referencedContent,
        createdAt: oldArtifactAt,
      },
      {
        sha256: orphanSha,
        sizeBytes: orphanContent.byteLength,
        content: orphanContent,
        createdAt: oldArtifactAt,
      },
    ]);
    const young = makeJob();
    young.task = {
      ...young.task,
      artifactSha256: new Uint8Array(Buffer.from(referencedSha, "hex")),
    };
    await saveJob(young, userId);

    const dry = await runRetention({ now: NOW, dryRun: true, batchSize: 100 }, db);
    expect(dry.dryRun).toBe(true);
    expect(dry.candidates.jobs).toBeGreaterThanOrEqual(1);
    expect(dry.candidates.taskArtifacts).toBeGreaterThanOrEqual(1);
    expect(dry.bytes.taskArtifacts).toBeGreaterThanOrEqual(orphanContent.byteLength);
    expect(await db.select().from(jobs).where(eq(jobs.id, job.jobId))).toHaveLength(1);

    const real = await runRetention({ now: NOW, batchSize: 100 }, db);
    expect(real.aborted).toBe(false);
    expect(await db.select().from(jobs).where(eq(jobs.id, job.jobId))).toHaveLength(0);
    const kept = await db
      .select()
      .from(taskArtifacts)
      .where(eq(taskArtifacts.sha256, referencedSha));
    expect(kept).toHaveLength(1);
    const removed = await db
      .select()
      .from(taskArtifacts)
      .where(eq(taskArtifacts.sha256, orphanSha));
    expect(removed).toHaveLength(0);
  });
});
