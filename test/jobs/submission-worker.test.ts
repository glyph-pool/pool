import { eq, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { PostgresAssignmentLeaseStore } from "../../src/jobs/leases.ts";
import { createProviderJobSource } from "../../src/jobs/provider-source.ts";
import { readIdentityRecord } from "../../src/jobs/record.ts";
import {
  identityRecordEvents,
  identityRecords,
  providerIdentityLeases,
  providerJobIdentities,
  providerParentStates,
  providerSubmissions,
} from "../../src/jobs/schema.ts";
import { ProviderSubmissionWorker } from "../../src/jobs/submission-worker.ts";
import { taskArtifactStore } from "../../src/mining/artifacts.ts";
import { bytesToHex } from "../../src/mining/hash.ts";
import { shareCreditWeight } from "../../src/mining/job.ts";
import { jobs, shares, taskArtifacts, verdicts } from "../../src/mining/schema.ts";
import { miningStore } from "../../src/mining/store.ts";
import type { MiningJob } from "../../src/mining/types.ts";
import { createProviderClient } from "../../src/provider/index.ts";
import { instrumentDatabase } from "../db/instrument.ts";
import { TOKEN } from "../provider/fixtures.ts";
import {
  defaultAcceptedReply,
  defaultLookupReply,
  type FixtureProvider,
  setAnchor,
  startFixtureProvider,
  TEST_IDENTITY,
  TEST_SPECTRUM_DIGEST,
} from "./support.ts";

const providers: FixtureProvider[] = [];
const userIds: string[] = [];
const artifactHashes = new Set<string>();

async function cleanup(): Promise<void> {
  for (const userId of userIds.splice(0)) {
    const leases = await db
      .select({ identity: providerIdentityLeases.identity })
      .from(providerIdentityLeases)
      .where(eq(providerIdentityLeases.userId, userId));
    if (leases.length > 0) {
      const identities = leases.map((lease) => lease.identity);
      await db
        .delete(identityRecordEvents)
        .where(inArray(identityRecordEvents.identity, identities));
      await db.delete(identityRecords).where(inArray(identityRecords.identity, identities));
      await db.delete(providerParentStates).where(
        inArray(
          providerParentStates.identity,
          leases.map((lease) => lease.identity),
        ),
      );
    }
    await db.execute(
      sql`delete from shares where job_id in (select id from jobs where user_id = ${userId})`,
    );
    await db.delete(providerJobIdentities).where(eq(providerJobIdentities.userId, userId));
    await db.delete(jobs).where(eq(jobs.userId, userId));
    await db.delete(providerIdentityLeases).where(eq(providerIdentityLeases.userId, userId));
  }
  if (artifactHashes.size > 0) {
    await db.delete(taskArtifacts).where(inArray(taskArtifacts.sha256, [...artifactHashes]));
  }
  artifactHashes.clear();
}

afterEach(async () => {
  await Promise.all(providers.splice(0).map(async (provider) => await provider.close()));
  await cleanup();
});

afterAll(async () => {
  await cleanup();
});

let clock = 10_000_000;

async function setup(): Promise<{
  provider: FixtureProvider;
  userId: string;
  job: MiningJob;
  worker: ProviderSubmissionWorker;
}> {
  const provider = await startFixtureProvider();
  providers.push(provider);
  const userId = `jobs-worker-test-${crypto.randomUUID()}`;
  userIds.push(userId);

  const client = createProviderClient({
    baseUrl: provider.server.baseUrl,
    token: TOKEN,
    maxAttempts: 1,
    retryBaseDelayMs: 1,
    sleep: async () => {},
  });
  const jobSource = createProviderJobSource({
    client,
    artifactStore: taskArtifactStore,
    publicApiBaseUrl: "https://pool.test",
    leaseStore: new PostgresAssignmentLeaseStore(),
    clock: () => clock,
    refreshIntervalMs: 1,
    staleGraceMs: 0,
    jobTtlMs: 600_000,
  });
  const snapshot = await jobSource.snapshotFor({ userId, rigId: "rig-worker" });
  if (!snapshot.job) throw new Error("expected a provider job");
  artifactHashes.add(bytesToHex(snapshot.job.task.artifactSha256));

  const worker = new ProviderSubmissionWorker({
    client,
    clock: () => clock,
    baseBackoffMs: 1_000,
    maxBackoffMs: 10_000,
    lockTtlMs: 30_000,
  });

  return { provider, userId, job: snapshot.job, worker };
}

function solution(first = 1): Uint8Array {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  bytes[0] = first;
  return bytes;
}

async function recordAccepted(
  userId: string,
  jobId: string,
  options: {
    solution: Uint8Array;
    nonce: bigint;
    score: bigint;
    shift?: number;
    parentScore?: bigint;
    parentShift?: number;
    receivedAt: Date;
  },
): Promise<string> {
  const share = await miningStore.recordShare({
    userId,
    jobId,
    clientShareId: uuidv7(),
    nonce: options.nonce,
    solution: options.solution,
    receivedAt: options.receivedAt,
    verdict: {
      status: "accepted",
      final: false,
      score: options.score,
      shift: options.shift ?? 0,
      ...(options.parentScore === undefined ? {} : { parentScore: options.parentScore }),
      ...(options.parentShift === undefined ? {} : { parentShift: options.parentShift }),
    },
  });
  return share.id;
}

async function shareRow(shareId: string) {
  const rows = await db.select().from(shares).where(eq(shares.id, shareId));
  return rows[0];
}

async function shareVerdicts(shareId: string) {
  return await db
    .select()
    .from(verdicts)
    .where(eq(verdicts.shareId, shareId))
    .orderBy(verdicts.revision);
}

async function submissionRow(shareId: string) {
  const rows = await db
    .select()
    .from(providerSubmissions)
    .where(eq(providerSubmissions.shareId, shareId));
  return rows[0];
}

/** The provider identity the job source actually bound to the job. */
async function jobIdentity(jobId: string): Promise<string> {
  const rows = await db
    .select({ identity: providerJobIdentities.identity })
    .from(providerJobIdentities)
    .where(eq(providerJobIdentities.jobId, jobId));
  const identity = rows[0]?.identity;
  if (!identity) throw new Error("expected a provider identity mapping");
  return identity;
}

describe("ProviderSubmissionWorker", () => {
  it("submits an accepted share exactly once and records the provider verdict", async () => {
    clock = 10_000_000;
    const { provider, userId, job, worker } = await setup();
    const bytes = solution(1);
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: bytes,
      nonce: 7n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    const summary = await worker.runOnce();
    // The worker scans the whole journal; other rows may be due in a shared
    // test database, so only this share's outcome is asserted.
    expect(summary.submitted).toBe(1);
    expect(summary.scanned).toBeGreaterThanOrEqual(1);

    expect(provider.submissions).toHaveLength(1);
    const submission = provider.submissions[0];
    expect(submission?.payload).toMatchObject({
      epoch: job.epoch,
      parentTick: 0,
      parentIndex: 4_294_967_295,
      anchorTick: job.anchor.tick,
      claimedScore: 4_000,
    });
    // provider nonce is the full 32-byte solution, never the uint64 hint
    expect(submission?.payload.nonce).toBe(bytesToHex(bytes));
    expect(submission?.payload.nonce).not.toBe("0000000000000007");
    expect(submission?.idempotencyKey).toBeTruthy();

    const row = await submissionRow(shareId);
    expect(row?.state).toBe("accepted");
    expect(row?.providerReference).toBe(`ant-${bytesToHex(bytes).slice(0, 16)}`);
    expect(row?.providerScore).toBe("4100");

    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("accepted");

    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict).toMatchObject({
      status: "accepted",
      final: true,
      credit: shareCreditWeight(4_100n, 0, { poolThreshold: 4_350n, parentShift: 0 }).toString(),
      providerReference: `ant-${bytesToHex(bytes).slice(0, 16)}`,
    });

    // A second poll, and a fresh worker after a restart, never resubmit.
    await worker.runOnce();
    const restarted = new ProviderSubmissionWorker({
      client: createProviderClient({ baseUrl: provider.server.baseUrl, token: TOKEN }),
      clock: () => clock,
    });
    await restarted.runOnce();
    expect(provider.submissions).toHaveLength(1);
    expect((await shareRow(shareId))?.status).toBe("accepted");
  });

  it("retries 5xx with the same idempotency key after a restart", async () => {
    clock = 11_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.submitReply = (payload) =>
      provider.submissions.length < 2 ? { status: 503 } : defaultAcceptedReply(payload);
    const bytes = solution(1);
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: bytes,
      nonce: 2n,
      score: 4_100n,
      receivedAt: new Date(clock),
    });

    const first = await worker.runOnce();
    expect(first.retried).toBe(1);
    expect(provider.submissions).toHaveLength(1);
    const pending = await submissionRow(shareId);
    expect(pending?.state).toBe("pending");
    expect(pending?.attempts).toBe(1);
    expect(pending?.nextAttemptAt?.getTime()).toBeGreaterThan(clock);
    expect((await shareRow(shareId))?.final).toBe(false);
    expect(await shareVerdicts(shareId)).toHaveLength(1);

    // Simulate a crash after the claim: a stale "submitting" lock must be
    // recoverable without changing the idempotency key.
    await db
      .update(providerSubmissions)
      .set({ state: "submitting", lockedUntil: new Date(clock - 1), nextAttemptAt: null })
      .where(eq(providerSubmissions.shareId, shareId));

    clock += 1_500;
    const restarted = new ProviderSubmissionWorker({
      client: createProviderClient({
        baseUrl: provider.server.baseUrl,
        token: TOKEN,
        maxAttempts: 1,
      }),
      clock: () => clock,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
    });
    await restarted.runOnce();
    expect(provider.submissions).toHaveLength(2);
    expect(provider.submissions[0]?.idempotencyKey).toBe(provider.submissions[1]?.idempotencyKey);
    expect((await shareRow(shareId))?.final).toBe(true);

    clock += 60_000;
    await restarted.runOnce();
    expect(provider.submissions).toHaveLength(2);
  });

  it("never credits a provider rejection", async () => {
    clock = 12_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.submitReply = () => ({
      status: 200,
      body: {
        mode: "live",
        dedupId: "ant-0000000000000001",
        status: "rejected",
        verdict: "unacceptable",
        verdictCode: 5,
        epoch: 243,
        receivedTick: 93225924,
        hosted: true,
      },
    });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 3n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("rejected");
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict?.status).toBe("rejected");
    expect(providerVerdict?.credit).toBeNull();

    clock += 60_000;
    await worker.runOnce();
    expect(provider.submissions).toHaveLength(1);
  });

  it("treats a provider duplicate verdict as final with no credit", async () => {
    clock = 13_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.submitReply = () => ({
      status: 200,
      body: {
        mode: "live",
        dedupId: "ant-0000000000000002",
        status: "accepted",
        verdict: "duplicate",
        verdictCode: 3,
        epoch: 243,
        receivedTick: 93225924,
        hosted: true,
      },
    });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 4n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict).toMatchObject({
      status: "rejected",
      final: true,
      duplicate: true,
      credit: null,
      reasonCode: "SHARE_DUPLICATE",
    });
    expect((await submissionRow(shareId))?.state).toBe("duplicate");
    expect(provider.submissions).toHaveLength(1);
  });

  it("rejects an above-threshold score without contacting the provider", async () => {
    clock = 14_000_000;
    const { provider, userId, job, worker } = await setup();
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 5n,
      score: 5_000n, // 4350 is the provider error-count maximum
      receivedAt: new Date(clock),
    });

    const summary = await worker.runOnce();
    expect(summary.finalized).toBe(1);
    expect(provider.submissions).toHaveLength(0);
    const share = await shareRow(shareId);
    expect(share?.status).toBe("rejected");
    expect(share?.final).toBe(true);
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict?.reasonCode).toBe("SCORE_ABOVE_THRESHOLD");
    expect(providerVerdict?.credit).toBeNull();
  });

  it("marks a provider 409 as stale and never credits it", async () => {
    clock = 15_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.submitReply = () => ({ status: 409 });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 6n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    const share = await shareRow(shareId);
    expect(share?.status).toBe("stale");
    expect(share?.final).toBe(true);
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict?.reasonCode).toBe("PROVIDER_STALE");
    expect(providerVerdict?.credit).toBeNull();
    expect(provider.submissions).toHaveLength(1);
  });

  it("deduplicates by solution hash across jobs (never two provider submits)", async () => {
    clock = 16_000_000;
    const { provider, userId, job, worker } = await setup();
    const bytes = solution(1);
    const firstShare = await recordAccepted(userId, job.jobId, {
      solution: bytes,
      nonce: 1n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    const client = createProviderClient({
      baseUrl: provider.server.baseUrl,
      token: TOKEN,
      maxAttempts: 1,
    });
    const jobSource = createProviderJobSource({
      client,
      artifactStore: taskArtifactStore,
      publicApiBaseUrl: "https://pool.test",
      leaseStore: new PostgresAssignmentLeaseStore(),
      clock: () => clock,
      refreshIntervalMs: 1,
      staleGraceMs: 0,
      jobTtlMs: 600_000,
    });
    const anchorTick = job.anchor.tick;
    setAnchor(provider.state, anchorTick + 3);
    // The durable job is intentionally stable for its TTL; cross-job dedup
    // requires a genuinely new job, so pass the first deadline.
    clock += 600_001;
    const secondSnapshot = await jobSource.snapshotFor({ userId, rigId: "rig-worker" });
    if (!secondSnapshot.job) throw new Error("expected second job");
    artifactHashes.add(bytesToHex(secondSnapshot.job.task.artifactSha256));
    const secondShare = await recordAccepted(userId, secondSnapshot.job.jobId, {
      solution: bytes,
      nonce: 1n,
      score: 4_000n,
      receivedAt: new Date(clock + 1),
    });

    await worker.runOnce();
    expect(provider.submissions).toHaveLength(1);
    expect((await shareRow(firstShare))?.final).toBe(true);
    expect((await shareRow(firstShare))?.status).toBe("accepted");
    const duplicate = await shareRow(secondShare);
    expect(duplicate?.final).toBe(true);
    expect(duplicate?.status).toBe("stale");
    const duplicateVerdict = (await shareVerdicts(secondShare)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(duplicateVerdict).toMatchObject({
      status: "stale",
      reasonCode: "SHARE_DUPLICATE",
      duplicate: false,
      credit: null,
    });
    // The duplicate share never gets its own submission journal row.
    expect(await submissionRow(secondShare)).toBeUndefined();
  });

  it("keeps a pending provider verdict pending and resolves it by lookup without resubmitting", async () => {
    clock = 17_000_000;
    const { provider, userId, job, worker } = await setup();
    const bytes = solution(1);
    provider.submitReply = () => ({
      status: 200,
      body: {
        mode: "live",
        dedupId: "ant-0000000000000009",
        status: "pending",
        verdict: "pending",
        verdictCode: 0,
        epoch: 243,
        receivedTick: 93225924,
        hosted: true,
      },
    });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: bytes,
      nonce: 8n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    expect((await submissionRow(shareId))?.state).toBe("awaiting_verdict");
    expect((await shareRow(shareId))?.final).toBe(false);

    provider.lookupReply = () => ({
      status: 200,
      body: {
        count: 1,
        solutions: [
          {
            dedupId: "ant-0000000000000009",
            epoch: 243,
            identity: (provider.state.assignments.seeds ?? [])[0]?.identity ?? "",
            source: "ant-direct",
            seed: provider.state.context.spectrumDigest,
            nonce: bytesToHex(bytes),
            status: "expired",
            stagedAt: "2026-12-09T14:14:41.653524Z",
            onchain: null,
          },
        ],
      },
    });
    clock += 2_000;
    await worker.runOnce();
    expect(provider.submissions).toHaveLength(1);
    expect(provider.lookups.length).toBeGreaterThan(0);
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("stale");
  });

  it("holds provider acceptance as accepted_uncommitted until onchain, then credits", async () => {
    clock = 18_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.lookupReply = (dedupIds) => ({
      status: 200,
      body: {
        count: dedupIds.length,
        solutions: dedupIds.map((dedupId) => ({
          dedupId,
          epoch: 243,
          identity: TEST_IDENTITY,
          source: "ant-direct",
          seed: TEST_SPECTRUM_DIGEST,
          nonce: "0".repeat(64),
          status: "scored",
          stagedAt: "2026-12-09T14:14:41.653524Z",
          onchain: null,
          computedScore: 4_100,
        })),
      },
    });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 9n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    expect(provider.submissions).toHaveLength(1);
    expect((await submissionRow(shareId))?.state).toBe("accepted_uncommitted");
    expect((await shareRow(shareId))?.final).toBe(false);
    expect(await shareVerdicts(shareId)).toHaveLength(1);

    provider.lookupReply = defaultLookupReply;
    clock += 2_000;
    await worker.runOnce();
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("accepted");
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict).toMatchObject({
      status: "accepted",
      final: true,
      credit: shareCreditWeight(4_100n, 0, { poolThreshold: 4_350n, parentShift: 0 }).toString(),
    });
    expect((await submissionRow(shareId))?.state).toBe("accepted");
    expect(provider.submissions).toHaveLength(1);
  });

  it("turns a parent-gone retraction before onchain into a final stale verdict", async () => {
    clock = 19_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.submitReply = defaultAcceptedReply;
    provider.lookupReply = (dedupIds) => ({
      status: 200,
      body: {
        count: dedupIds.length,
        solutions: dedupIds.map((dedupId) => ({
          dedupId,
          epoch: 243,
          identity: TEST_IDENTITY,
          source: "ant-direct",
          seed: TEST_SPECTRUM_DIGEST,
          nonce: "0".repeat(64),
          status: "rejected",
          stagedAt: "2026-12-09T14:14:41.653524Z",
          onchain: null,
          rejectReason: "parent_gone",
        })),
      },
    });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 10n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("stale");
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict).toMatchObject({
      status: "stale",
      reasonCode: "PROVIDER_STALE",
      credit: null,
    });
    const journal = await submissionRow(shareId);
    expect(journal?.state).toBe("stale");
    expect(journal?.providerVerdict).toBe("parent_gone");
  });

  it("submits a shifted share above the frame-0 threshold and credits by weight", async () => {
    clock = 20_000_000;
    const { provider, userId, job, worker } = await setup();
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 11n,
      score: 5_000n, // above the 4350 frame-0 threshold, valid at shift > 0
      shift: 3,
      receivedAt: new Date(clock),
    });

    const summary = await worker.runOnce();
    expect(summary.submitted).toBe(1);
    expect(provider.submissions).toHaveLength(1);
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("accepted");
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict?.credit).toBe(
      shareCreditWeight(4_100n, 3, { poolThreshold: 4_350n, parentShift: 0 }).toString(),
    );
  });

  it("blocks a share whose job has no provider identity mapping", async () => {
    clock = 21_000_000;
    const { provider, userId, job, worker } = await setup();
    await db.delete(providerJobIdentities).where(eq(providerJobIdentities.jobId, job.jobId));
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 12n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    const summary = await worker.runOnce();
    expect(summary.blocked).toBe(1);
    expect(provider.submissions).toHaveLength(0);
    expect((await shareRow(shareId))?.final).toBe(false);
    const row = await submissionRow(shareId);
    expect(row?.state).toBe("blocked");
    expect(row?.identity).toBe("");
    expect(row?.lastError).toContain("provider identity");
  });

  it("blocks a share whose identity mapping disagrees with the job", async () => {
    clock = 22_000_000;
    const { provider, userId, job, worker } = await setup();
    await db
      .update(providerJobIdentities)
      .set({ epoch: job.epoch + 1 })
      .where(eq(providerJobIdentities.jobId, job.jobId));
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 13n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    const summary = await worker.runOnce();
    expect(summary.blocked).toBe(1);
    expect(provider.submissions).toHaveLength(0);
    expect((await shareRow(shareId))?.final).toBe(false);
    const row = await submissionRow(shareId);
    expect(row?.state).toBe("blocked");
    expect(row?.lastError).toContain("mapping epoch");
  });

  it("finalizes an accepted share stale when the onchain receipt never appears within the window", async () => {
    clock = 23_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.lookupReply = () => ({ status: 200, body: { count: 0, solutions: null } });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 14n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    expect((await submissionRow(shareId))?.state).toBe("accepted_uncommitted");
    expect((await shareRow(shareId))?.final).toBe(false);
    expect(provider.submissions).toHaveLength(1);

    clock += 3_700_000;
    await worker.runOnce();
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("stale");
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict).toMatchObject({
      status: "stale",
      reasonCode: "PROVIDER_UNCOMMITTED",
      credit: null,
    });
    expect(provider.submissions).toHaveLength(1);
  });

  it("submits exactly once when two workers race for the same share", async () => {
    clock = 24_000_000;
    const { provider, userId, job, worker } = await setup();
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 15n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });
    const rival = new ProviderSubmissionWorker({
      client: createProviderClient({
        baseUrl: provider.server.baseUrl,
        token: TOKEN,
        maxAttempts: 1,
      }),
      clock: () => clock,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
      lockTtlMs: 30_000,
    });

    const [first, second] = await Promise.all([worker.runOnce(), rival.runOnce()]);
    expect(first.scanned + second.scanned).toBeGreaterThanOrEqual(1);
    expect(provider.submissions).toHaveLength(1);
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("accepted");
  });

  it("marks an auth failure failed without fabricating a share verdict", async () => {
    clock = 25_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.submitReply = () => ({ status: 401 });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 16n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    const summary = await worker.runOnce();
    expect(summary.blocked).toBe(1);
    expect(provider.submissions).toHaveLength(1);
    const journal = await submissionRow(shareId);
    expect(journal?.state).toBe("failed");
    expect(journal?.lastError).toContain("HTTP 401");
    const share = await shareRow(shareId);
    expect(share?.final).toBe(false);
    expect(
      (await shareVerdicts(shareId)).filter((verdict) => verdict.stage === "provider"),
    ).toHaveLength(0);

    // A failed auth call is an operator state, not an implicit retry loop.
    await worker.runOnce();
    expect((await submissionRow(shareId))?.state).toBe("failed");
    expect(provider.submissions).toHaveLength(1);
  });

  it("keeps an accepted share pending through receipt lookup failures and expires it", async () => {
    clock = 26_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.lookupReply = () => ({ status: 404, body: { title: "receipt missing" } });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 17n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    expect((await submissionRow(shareId))?.state).toBe("accepted_uncommitted");
    expect((await shareRow(shareId))?.final).toBe(false);

    clock += 2_000;
    await worker.runOnce();
    const stillPending = await submissionRow(shareId);
    expect(stillPending?.state).toBe("accepted_uncommitted");
    expect(stillPending?.lastError).toContain("HTTP 404");
    expect((await shareRow(shareId))?.final).toBe(false);
    expect(
      (await shareVerdicts(shareId)).filter((verdict) => verdict.stage === "provider"),
    ).toHaveLength(0);

    clock += 3_700_000;
    await worker.runOnce();
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("stale");
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict).toMatchObject({
      status: "stale",
      reasonCode: "PROVIDER_UNCOMMITTED",
      credit: null,
    });
    expect(provider.submissions).toHaveLength(1);
  });

  it("does not reject a pending verdict when its receipt lookup fails", async () => {
    clock = 27_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.submitReply = () => ({
      status: 200,
      body: {
        mode: "live",
        dedupId: "ant-0000000000000018",
        status: "pending",
        verdict: "pending",
        verdictCode: 0,
        epoch: 243,
        receivedTick: 93225924,
        hosted: true,
      },
    });
    provider.lookupReply = () => ({ status: 404, body: { title: "lookup missing" } });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 18n,
      score: 4_000n,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    expect((await submissionRow(shareId))?.state).toBe("awaiting_verdict");

    clock += 2_000;
    await worker.runOnce();
    const journal = await submissionRow(shareId);
    expect(journal?.state).toBe("awaiting_verdict");
    expect(journal?.lastError).toContain("HTTP 404");
    expect((await shareRow(shareId))?.final).toBe(false);
    expect(provider.submissions).toHaveLength(1);
  });

  it("uses the verified local shift when the receipt carries an out-of-range shift", async () => {
    clock = 28_000_000;
    const { provider, userId, job, worker } = await setup();
    provider.lookupReply = (dedupIds) => {
      const reply = defaultLookupReply(dedupIds);
      if (reply.status === 200 && typeof reply.body === "object" && reply.body !== null) {
        const body = reply.body as { solutions: Array<Record<string, unknown>> | null };
        for (const solution of body.solutions ?? []) solution.computedShift = 999;
      }
      return reply;
    };
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 19n,
      score: 4_000n,
      shift: 3,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    const share = await shareRow(shareId);
    expect(share?.final).toBe(true);
    expect(share?.status).toBe("accepted");
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict?.shift).toBe(3);
    expect(providerVerdict?.credit).toBe(
      shareCreditWeight(4_100n, 3, { poolThreshold: 4_350n, parentShift: 0 }).toString(),
    );
    expect((await submissionRow(shareId))?.providerScore).toBe("4100");
  });

  it("looks up duplicate solution ownership once per run", async () => {
    clock = 26_000_000;
    const { provider, userId, job } = await setup();
    for (let index = 0; index < 5; index += 1) {
      await recordAccepted(userId, job.jobId, {
        solution: solution(index + 1),
        nonce: BigInt(30 + index),
        score: 4_000n,
        receivedAt: new Date(clock + index),
      });
    }
    const recorder = instrumentDatabase();
    const client = createProviderClient({
      baseUrl: provider.server.baseUrl,
      token: TOKEN,
      maxAttempts: 1,
      retryBaseDelayMs: 1,
      sleep: async () => {},
    });
    const worker = new ProviderSubmissionWorker({
      client,
      database: recorder.db,
      clock: () => clock,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
      lockTtlMs: 30_000,
    });
    try {
      recorder.reset();
      await worker.runOnce();
      const lookups = recorder.statements.filter(
        (statement) =>
          statement.startsWith('select "share_id", "solution_hash" from "provider_submissions"') &&
          statement.includes(" in ("),
      );
      expect(lookups).toHaveLength(1);
    } finally {
      await recorder.close();
    }
  });

  it("rejects a candidate that cannot beat the identity record without a provider call", async () => {
    clock = 29_000_000;
    const { provider, userId, job, worker } = await setup();
    const identity = await jobIdentity(job.jobId);
    await db.insert(identityRecords).values({
      identity,
      epoch: job.epoch,
      shift: 0,
      error: "4000",
      tick: 1,
      index: 1,
      source: "test",
      updatedAt: new Date(clock),
    });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 40n,
      score: 4_000n,
      shift: 0,
      receivedAt: new Date(clock),
    });

    const summary = await worker.runOnce();
    expect(summary.finalized).toBe(1);
    expect(provider.submissions).toHaveLength(0);

    const share = await shareRow(shareId);
    expect(share?.status).toBe("rejected");
    expect(share?.final).toBe(true);
    const providerVerdict = (await shareVerdicts(shareId)).find(
      (verdict) => verdict.stage === "provider",
    );
    expect(providerVerdict).toMatchObject({
      status: "rejected",
      reasonCode: "NOT_A_RECORD",
      credit: null,
    });
    expect((await submissionRow(shareId))?.state).toBe("rejected");
  });

  it("submits a candidate that strictly beats the identity record", async () => {
    clock = 30_000_000;
    const { provider, userId, job, worker } = await setup();
    const identity = await jobIdentity(job.jobId);
    await db.insert(identityRecords).values({
      identity,
      epoch: job.epoch,
      shift: 0,
      error: "4001",
      tick: 1,
      index: 1,
      source: "test",
      updatedAt: new Date(clock),
    });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 41n,
      score: 4_000n,
      shift: 0,
      receivedAt: new Date(clock),
    });

    const summary = await worker.runOnce();
    expect(summary.submitted).toBe(1);
    expect(provider.submissions).toHaveLength(1);
    expect((await shareRow(shareId))?.status).toBe("accepted");
    expect((await submissionRow(shareId))?.onchainTick).toBe(93_225_929);
  });

  it("advances the record only once a provider acceptance is on-chain", async () => {
    clock = 31_000_000;
    const { provider, userId, job, worker } = await setup();
    const identity = await jobIdentity(job.jobId);
    provider.lookupReply = (dedupIds) => ({
      status: 200,
      body: {
        count: dedupIds.length,
        solutions: dedupIds.map((dedupId) => ({
          dedupId,
          epoch: 243,
          identity: TEST_IDENTITY,
          source: "ant-direct",
          seed: TEST_SPECTRUM_DIGEST,
          nonce: "0".repeat(64),
          status: "scored",
          stagedAt: "2026-12-09T14:14:41.653524Z",
          onchain: null,
          computedScore: 4_100,
        })),
      },
    });
    const shareId = await recordAccepted(userId, job.jobId, {
      solution: solution(1),
      nonce: 42n,
      score: 4_000n,
      shift: 0,
      receivedAt: new Date(clock),
    });

    await worker.runOnce();
    expect((await submissionRow(shareId))?.state).toBe("accepted_uncommitted");
    expect(await readIdentityRecord(db, identity, job.epoch)).toBeNull();
    expect(
      await db
        .select({ id: identityRecordEvents.id })
        .from(identityRecordEvents)
        .where(eq(identityRecordEvents.identity, identity)),
    ).toHaveLength(0);

    provider.lookupReply = defaultLookupReply;
    clock += 2_000;
    await worker.runOnce();
    const record = await readIdentityRecord(db, identity, job.epoch);
    expect(record).toMatchObject({
      shift: 0,
      error: 4_100n,
      tick: 93_225_929,
      index: 1,
      onchainTick: 93_225_929,
      onchainIndex: 1,
    });
    const events = await db
      .select({ id: identityRecordEvents.id })
      .from(identityRecordEvents)
      .where(eq(identityRecordEvents.identity, identity));
    expect(events).toHaveLength(1);

    // Reconciling the same accepted share again never appends a second event.
    await worker.runOnce();
    expect(
      await db
        .select({ id: identityRecordEvents.id })
        .from(identityRecordEvents)
        .where(eq(identityRecordEvents.identity, identity)),
    ).toHaveLength(1);
  });
});
