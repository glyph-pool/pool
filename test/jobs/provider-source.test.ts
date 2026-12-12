import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import type {
  EngineJobRequest,
  EngineJobSelection,
  EngineJobSource,
} from "../../src/engine/job-source.ts";
import { PostgresAssignmentLeaseStore } from "../../src/jobs/leases.ts";
import { parentPolicyForIdentity } from "../../src/jobs/policy.ts";
import {
  createProviderJobSource,
  type ProviderJobSourceOptions,
  qubicEpochWindow,
} from "../../src/jobs/provider-source.ts";
import {
  providerIdentityLeases,
  providerJobIdentities,
  providerParentStates,
} from "../../src/jobs/schema.ts";
import { verifyGlyphTaskArtifact } from "../../src/jobs/task-artifact.ts";
import { taskArtifactStore } from "../../src/mining/artifacts.ts";
import { bytesToHex, sha256Hex } from "../../src/mining/hash.ts";
import {
  assertServableJob,
  miningJobFromPayload,
  miningJobToPayload,
} from "../../src/mining/job.ts";
import { jobs, taskArtifacts } from "../../src/mining/schema.ts";
import { miningStore, PostgresMiningStore } from "../../src/mining/store.ts";
import { JobSourceUnavailableError } from "../../src/mining/types.ts";
import { ANN_BYTES } from "../../src/protocol/constants.ts";
import { jobPayloadSchema } from "../../src/protocol/messages.ts";
import {
  type AntRootAnn,
  type AntTreeNode,
  createProviderClient,
} from "../../src/provider/index.ts";
import { instrumentDatabase } from "../db/instrument.ts";
import { loadFixture, TOKEN } from "../provider/fixtures.ts";
import {
  addTreeParent,
  type FixtureProvider,
  setAnchor,
  setEpoch,
  startFixtureProvider,
  TEST_IDENTITY,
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

async function provider(): Promise<FixtureProvider> {
  const instance = await startFixtureProvider();
  providers.push(instance);
  return instance;
}

function newUser(): string {
  const id = `jobs-test-${crypto.randomUUID()}`;
  userIds.push(id);
  return id;
}

let clock = 1_000_000;

function source(
  instance: FixtureProvider,
  overrides: Partial<ProviderJobSourceOptions> = {},
): ReturnType<typeof createProviderJobSource> {
  return createProviderJobSource({
    client: createProviderClient({
      baseUrl: instance.server.baseUrl,
      token: TOKEN,
      maxAttempts: 1,
      retryBaseDelayMs: 1,
      sleep: async () => {},
    }),
    artifactStore: taskArtifactStore,
    publicApiBaseUrl: "https://pool.test",
    leaseStore: new PostgresAssignmentLeaseStore(),
    clock: () => clock,
    refreshIntervalMs: 1,
    staleGraceMs: 0,
    jobTtlMs: 60_000,
    ...overrides,
  });
}

function rememberJob(job: { task: { artifactSha256: Uint8Array } }): void {
  artifactHashes.add(bytesToHex(job.task.artifactSha256));
}

/** Fake engine boundary; `calls` records every request the provider makes. */
function engineHook(
  decide: (
    request: EngineJobRequest,
  ) => EngineJobSelection | null | Promise<EngineJobSelection | null>,
  calls: EngineJobRequest[] = [],
): EngineJobSource {
  return {
    parentFor: async (request) => {
      calls.push(request);
      return await decide(request);
    },
  };
}

describe("ProviderJobSource", () => {
  it("derives the weekly Qubic epoch window ending Wednesday 12:00 UTC", () => {
    const window = qubicEpochWindow(Date.parse("2026-12-10T16:00:00.000Z"));
    expect(new Date(window.endsAt).toISOString()).toBe("2026-12-16T12:00:00.000Z");
    expect(new Date(window.startsAt).toISOString()).toBe("2026-12-09T12:00:00.000Z");
  });

  it("builds a real-shaped root job from provider fixtures and stores a verified artifact", async () => {
    clock = 1_000_000;
    const instance = await provider();
    const userId = newUser();
    const result = await source(instance).snapshotFor({ userId, rigId: "rig-alpha" });

    expect(result.epoch).toMatchObject({ epoch: 243, phase: "mining" });
    expect(result.difficulty).toMatchObject({ pool: 4350n, network: 3504n });
    const job = result.job;
    expect(job).not.toBeNull();
    if (!job) return;
    rememberJob(job);

    assertServableJob(job);
    // The exact GPP/1 wire payload a mock rig session receives.
    const payload = miningJobToPayload(job);
    expect(jobPayloadSchema.safeParse(payload).success).toBe(true);
    expect(job.epoch).toBe(243);
    expect(job.anchor.tick).toBe(instance.state.anchor.tick);
    expect(Buffer.from(job.anchor.digest).toString("hex")).toBe(instance.state.anchor.digest);
    expect(job.parent.tick).toBe(0);
    expect(job.parent.index).toBe(4_294_967_295);
    expect(job.parent.score).toBe(4_294_967_295n);
    expect(job.parent.shift).toBe(0);
    expect(result.shiftLimit).toBe(6);
    expect(job.parent.ann.byteLength).toBe(ANN_BYTES);
    expect(Buffer.from(job.parent.ann).toString("hex")).toBe(instance.state.rootAnn.annHex);

    expect(Buffer.from(job.task.topologyHash).toString("hex")).toBe(
      instance.state.context.topologyHash.toLowerCase(),
    );
    expect(Buffer.from(job.task.dataHash).toString("hex")).toBe(
      instance.state.context.dataHash.toLowerCase(),
    );
    expect(job.thresholds).toEqual({ pool: 4350n, network: 3504n });
    expect(job.nonce).toEqual({ min: 0n, max: 255n });
    expect(job.algorithm).toEqual({ id: "bpp9000", version: "1.0.0" });
    expect(job.task.artifactUrl).toMatch(/^https:\/\/pool\.test\/v1\/tasks\/[0-9a-f]{64}$/);

    const artifact = await taskArtifactStore.get(bytesToHex(job.task.artifactSha256));
    expect(artifact).not.toBeNull();
    if (!artifact) return;
    expect(artifact.sizeBytes).toBe(job.task.sizeBytes);
    expect(sha256Hex(artifact.content)).toBe(bytesToHex(job.task.artifactSha256));
    const bundle = verifyGlyphTaskArtifact(artifact.content, {
      sha256: bytesToHex(job.task.artifactSha256),
      sizeBytes: job.task.sizeBytes,
    });
    expect(bundle.version).toBe("glyph-task-v1");
    expect(bundle.epoch).toBe(243);
    expect(bundle.anchorTick).toBe(job.anchor.tick);
    expect(bundle.spectrumDigest).toBe(instance.state.context.spectrumDigest.toLowerCase());
    expect(bundle.topologyHash).toBe(instance.state.context.topologyHash.toLowerCase());
    expect(bundle.dataHash).toBe(instance.state.context.dataHash.toLowerCase());
    expect(bundle.shiftLimit).toBe(6);
    expect(bundle.baseHour).toBe(40_823);
    expect(bundle.targets.length).toBe(8_766);
    expect(bundle.targets).toBe(instance.state.taskData.targets);

    const mapping = await db
      .select()
      .from(providerJobIdentities)
      .where(eq(providerJobIdentities.jobId, job.jobId));
    expect(mapping[0]?.identity).toBeTruthy();
    const assigned = instance.state.assignments.seeds?.find(
      (candidate) => candidate.identity === mapping[0]?.identity,
    );
    expect(assigned).toBeTruthy();
    if (!assigned) return;
    expect(Buffer.from(job.seed).equals(Buffer.from(assigned.publicKey, "base64"))).toBe(true);
    expect(result.epochMiningSeed).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(result.epochMiningSeed ?? []).toString("hex")).toBe(
      instance.state.context.spectrumDigest.toLowerCase(),
    );

    const stored = await miningStore.getJob(userId, job.jobId);
    expect(stored?.userId).toBe(userId);
    expect(stored?.epoch.phase).toBe("mining");

    expect(mapping[0]?.poolThreshold).toBe("4350");
    expect(mapping[0]?.parentTick).toBe(0);
    expect(mapping[0]?.parentIndex).toBe(4_294_967_295);
    expect(mapping[0]?.parentShift).toBe(0);
    expect(mapping[0]?.parentDepth).toBe(0);
    expect(mapping[0]?.taskShiftLimit).toBe(6);

    const lease = await db
      .select()
      .from(providerIdentityLeases)
      .where(eq(providerIdentityLeases.userId, userId));
    expect(lease).toHaveLength(1);
    expect(lease[0]?.identity).toBe(mapping[0]?.identity);
    expect(lease[0]?.rigId).toBe("rig-alpha");
    expect(lease[0]?.epoch).toBe(243);
  });

  it("rejects provider data whose task hash or root ANN is invalid", async () => {
    clock = 2_000_000;
    const instance = await provider();
    instance.state.rootAnn.annBytes = 1;
    instance.state.rootAnn.annHex = "00";
    const userId = newUser();
    await expect(
      source(instance, { staleGraceMs: 0 }).snapshotFor({ userId, rigId: "rig-invalid" }),
    ).rejects.toBeInstanceOf(JobSourceUnavailableError);

    clock += 10;
    instance.state.rootAnn = loadFixture<AntRootAnn>("root-ann");
    instance.state.taskData.valid = false;
    await expect(
      source(instance, { staleGraceMs: 0 }).snapshotFor({ userId, rigId: "rig-invalid-2" }),
    ).rejects.toBeInstanceOf(JobSourceUnavailableError);
  });

  it("leases distinct identities to lanes on one GPU rig", async () => {
    clock = 4_000_000;
    const instance = await provider();
    const userId = newUser();
    const jobSource = source(instance);
    const lane0 = await jobSource.snapshotFor({ userId, rigId: "rig-gpu" }, 0);
    const lane1 = await jobSource.snapshotFor({ userId, rigId: "rig-gpu" }, 1);
    expect(lane0.job).not.toBeNull();
    expect(lane1.job).not.toBeNull();
    if (!lane0.job || !lane1.job) return;
    rememberJob(lane0.job);
    rememberJob(lane1.job);
    expect(lane1.job.jobId).not.toBe(lane0.job.jobId);

    const leases = await db
      .select({
        identity: providerIdentityLeases.identity,
        lane: providerIdentityLeases.lane,
      })
      .from(providerIdentityLeases)
      .where(eq(providerIdentityLeases.userId, userId));
    expect(leases).toHaveLength(2);
    expect(new Set(leases.map((lease) => lease.lane))).toEqual(new Set([0, 1]));
    expect(new Set(leases.map((lease) => lease.identity)).size).toBe(2);

    const mappings = await db
      .select({
        lane: providerJobIdentities.lane,
        jobId: providerJobIdentities.jobId,
        allocationPolicy: providerJobIdentities.allocationPolicy,
        parentPolicy: providerJobIdentities.parentPolicy,
      })
      .from(providerJobIdentities)
      .where(eq(providerJobIdentities.userId, userId));
    expect(new Set(mappings.map((row) => row.lane))).toEqual(new Set([0, 1]));
    expect(mappings.every((row) => row.allocationPolicy === "greedy")).toBe(true);
    expect(mappings.every((row) => row.parentPolicy === "best")).toBe(true);
  });

  it("labels the A/B split on the durable work mapping", async () => {
    clock = 4_100_000;
    const instance = await provider();
    const userId = newUser();
    const jobSource = source(instance, {
      allocationPolicy: "coverage",
      parentAbSplit: true,
    });
    const lane0 = await jobSource.snapshotFor({ userId, rigId: "rig-ab" }, 0);
    const lane1 = await jobSource.snapshotFor({ userId, rigId: "rig-ab" }, 1);
    if (!lane0.job || !lane1.job) throw new Error("expected both lanes to receive work");
    rememberJob(lane0.job);
    rememberJob(lane1.job);
    const mappings = await db
      .select({
        identity: providerJobIdentities.identity,
        lane: providerJobIdentities.lane,
        allocationPolicy: providerJobIdentities.allocationPolicy,
        parentPolicy: providerJobIdentities.parentPolicy,
      })
      .from(providerJobIdentities)
      .where(eq(providerJobIdentities.userId, userId));
    expect(mappings).toHaveLength(2);
    expect(mappings.every((row) => row.allocationPolicy === "coverage")).toBe(true);
    for (const row of mappings) {
      expect(row.parentPolicy).toBe(parentPolicyForIdentity(row.identity, true));
    }
  });

  it("keeps a job stable across anchor rotation until its deadline", async () => {
    clock = 3_000_000;
    const instance = await provider();
    const userId = newUser();
    const jobSource = source(instance);
    const first = await jobSource.snapshotFor({ userId, rigId: "rig-anchor" });
    expect(first.job).not.toBeNull();
    if (!first.job) return;
    rememberJob(first.job);

    const firstId = first.job.jobId;
    const firstDeadline = first.job.deadline;
    const anchorTick = instance.state.anchor.tick ?? 0;
    setAnchor(instance.state, anchorTick + 7);
    clock += 10;
    const second = await jobSource.snapshotFor({ userId, rigId: "rig-anchor" });
    // The rig keeps walking the same job; a newer anchor does not reset the
    // deadline under it.
    expect(second.job?.jobId).toBe(firstId);
    expect(second.job?.deadline).toBe(firstDeadline);
    expect(second.job?.anchor.tick).toBe(anchorTick);
    const liveRow = await db.select().from(jobs).where(eq(jobs.id, firstId));
    expect(liveRow[0]?.cancelledAt).toBeNull();

    // Only after the TTL does the source issue work for the new anchor.
    clock += 60_001;
    const third = await jobSource.snapshotFor({ userId, rigId: "rig-anchor" });
    expect(third.job?.jobId).not.toBe(firstId);
    expect(third.job?.anchor.tick).toBe(anchorTick + 7);
    if (third.job) rememberJob(third.job);

    const oldRow = await db.select().from(jobs).where(eq(jobs.id, firstId));
    expect(oldRow[0]?.cancelledAt).not.toBeNull();
    expect(oldRow[0]?.cancelReason).toBe("expired");
  });

  it("reuses the durable live job after a restart", async () => {
    clock = 3_500_000;
    const instance = await provider();
    const userId = newUser();
    const first = await source(instance).snapshotFor({ userId, rigId: "rig-restart" });
    if (!first.job) throw new Error("expected first job");
    rememberJob(first.job);

    clock += 10;
    // A fresh source has no in-memory job cache, like a restarted process.
    const second = await source(instance).snapshotFor({ userId, rigId: "rig-restart" });
    expect(second.job?.jobId).toBe(first.job.jobId);
    expect(second.job?.deadline).toBe(first.job.deadline);

    const oldRow = await db.select().from(jobs).where(eq(jobs.id, first.job.jobId));
    expect(oldRow[0]?.cancelledAt).toBeNull();
  });

  it("does not reuse a job whose parent ANN was nulled and cancels it after grace", async () => {
    clock = 3_620_000;
    const instance = await provider();
    const userId = newUser();
    const first = await source(instance).snapshotFor({ userId, rigId: "rig-null-ann" });
    if (!first.job) throw new Error("expected first job");
    rememberJob(first.job);

    await db.update(jobs).set({ parentAnn: null }).where(eq(jobs.id, first.job.jobId));
    clock += 10;

    // A restart has no cache; a null-ANN row is never served or reused.
    const second = await source(instance).snapshotFor({ userId, rigId: "rig-null-ann" });
    expect(second.job).not.toBeNull();
    expect(second.job?.jobId).not.toBe(first.job.jobId);
    if (second.job) rememberJob(second.job);

    const oldRow = await db.select().from(jobs).where(eq(jobs.id, first.job.jobId));
    expect(oldRow[0]?.parentAnn).toBeNull();
    expect(oldRow[0]?.cancelledAt).toBeNull();
    expect(oldRow[0]?.supersededAt).not.toBeNull();
    const graceUntil = oldRow[0]?.graceUntil;
    expect(graceUntil).not.toBeNull();

    const during = await miningStore.getJob(
      userId,
      first.job.jobId,
      (graceUntil?.getTime() ?? 0) - 1,
    );
    expect(during?.cancelledAt).toBeNull();
    const after = await miningStore.getJob(
      userId,
      first.job.jobId,
      (graceUntil?.getTime() ?? 0) + 1,
    );
    expect(after?.cancelledAt).not.toBeNull();
    expect(after?.cancelReason).toBe("replaced");
  });

  it("issues a fresh job when a lease is taken over by another rig", async () => {
    clock = 3_800_000;
    const instance = await provider();
    const onlySeed = instance.state.assignments.seeds?.[0];
    if (!onlySeed) throw new Error("fixture has no assignment seed");
    instance.state.assignments.seeds = [structuredClone(onlySeed)];
    const firstUser = newUser();
    const secondUser = newUser();
    const jobSource = source(instance, {
      leaseTtlMs: 50,
      pinnedIdentities: [onlySeed.identity],
    });
    const first = await jobSource.snapshotFor({ userId: firstUser, rigId: "rig-takeover-a" });
    if (!first.job) throw new Error("expected first job");
    rememberJob(first.job);

    clock += 100; // past the lease TTL: the second rig takes the identity over
    const second = await jobSource.snapshotFor({ userId: secondUser, rigId: "rig-takeover-b" });
    if (!second.job) throw new Error("expected takeover job");
    rememberJob(second.job);
    expect(second.job.jobId).not.toBe(first.job.jobId);

    const stored = await miningStore.getJob(secondUser, second.job.jobId);
    expect(stored?.userId).toBe(secondUser);
    const oldRow = await db.select().from(jobs).where(eq(jobs.id, first.job.jobId));
    // A takeover is a replacement: the old job keeps its grace window instead
    // of being cancelled the instant the successor exists.
    expect(oldRow[0]?.cancelledAt).toBeNull();
    expect(oldRow[0]?.supersededAt).not.toBeNull();
    expect(oldRow[0]?.graceUntil).not.toBeNull();
    expect(oldRow[0]?.graceUntil?.getTime()).toBeLessThanOrEqual(
      oldRow[0]?.deadlineAt.getTime() ?? 0,
    );
  });

  it("expires jobs from a previous epoch and never serves the old snapshot", async () => {
    clock = 4_000_000;
    const instance = await provider();
    const userId = newUser();
    const jobSource = source(instance);
    const first = await jobSource.snapshotFor({ userId, rigId: "rig-epoch" });
    if (!first.job) throw new Error("expected first job");
    rememberJob(first.job);

    setEpoch(instance.state, 244);
    clock += 10;
    const second = await jobSource.snapshotFor({ userId, rigId: "rig-epoch" });
    expect(second.epoch?.epoch).toBe(244);
    expect(second.job?.epoch).toBe(244);
    expect(second.job?.jobId).not.toBe(first.job.jobId);
    if (second.job) rememberJob(second.job);

    const oldRow = await db.select().from(jobs).where(eq(jobs.id, first.job.jobId));
    expect(oldRow[0]?.cancelledAt).not.toBeNull();
  });

  it("leases one lane per identity and lets another lane share the tree", async () => {
    clock = 5_000_000;
    const instance = await provider();
    const onlySeed = instance.state.assignments.seeds?.[0];
    if (!onlySeed) throw new Error("fixture has no assignment seed");
    instance.state.assignments.seeds = [structuredClone(onlySeed)];
    const userId = newUser();
    const jobSource = source(instance);

    const first = await jobSource.snapshotFor({ userId, rigId: "rig-one" });
    expect(first.job).not.toBeNull();
    if (first.job) rememberJob(first.job);

    clock += 10;
    const second = await jobSource.snapshotFor({ userId, rigId: "rig-two" });
    expect(second.job).not.toBeNull();
    if (second.job) rememberJob(second.job);
    expect(second.epoch?.phase).toBe("mining");

    clock += 10;
    const repeat = await jobSource.snapshotFor({ userId, rigId: "rig-one" });
    expect(repeat.job?.jobId).toBe(first.job?.jobId);

    const leases = await db
      .select()
      .from(providerIdentityLeases)
      .where(eq(providerIdentityLeases.identity, TEST_IDENTITY));
    expect(leases).toHaveLength(2);
    expect(leases.map((lease) => lease.rigId).sort()).toEqual(["rig-one", "rig-two"]);
  });

  it("returns no job (but keeps the epoch) when the provider is not mining", async () => {
    clock = 6_000_000;
    const instance = await provider();
    instance.state.anchor = { mode: "live", epoch: 243, status: "awaiting_first_anchor" };
    const userId = newUser();
    const result = await source(instance).snapshotFor({ userId, rigId: "rig-waiting" });
    expect(result.job).toBeNull();
    expect(result.epoch?.epoch).toBe(243);
    expect(result.difficulty?.pool).toBe(4350n);
  });

  it("builds a depth job from the provider tree with that parent's ANN and shift", async () => {
    clock = 8_000_000;
    const instance = await provider();
    const userId = newUser();
    const ann = Uint8Array.from({ length: ANN_BYTES }, (_, index) => index & 0xff);
    const node: AntTreeNode = {
      selfTick: 93_225_900,
      selfIndex: 2,
      parentTick: 93_225_800,
      parentIndex: 1,
      score: 120,
      shift: 5,
      childCount: 0,
      anchorTick: 93_225_890,
      depth: 2,
      nonce: "ab".repeat(32),
    };
    addTreeParent(instance, node, ann);

    const result = await source(instance).snapshotFor({ userId, rigId: "rig-depth" });
    expect(result.shiftLimit).toBe(6);
    const job = result.job;
    expect(job).not.toBeNull();
    if (!job) return;
    rememberJob(job);

    expect(job.parent.tick).toBe(node.selfTick);
    expect(job.parent.index).toBe(node.selfIndex);
    expect(job.parent.score).toBe(120n);
    expect(job.parent.shift).toBe(5);
    expect(Buffer.from(job.parent.ann).equals(Buffer.from(ann))).toBe(true);
    // The wire payload carries the parent shift.
    expect(miningJobToPayload(job).parent.shift).toBe(5);

    const mapping = await db
      .select()
      .from(providerJobIdentities)
      .where(eq(providerJobIdentities.jobId, job.jobId));
    expect(mapping[0]).toMatchObject({
      parentTick: node.selfTick,
      parentIndex: node.selfIndex,
      parentShift: 5,
      parentDepth: 2,
      taskShiftLimit: 6,
    });
    expect(bytesToHex(mapping[0]?.parentAnnSha256 ?? new Uint8Array())).toBe(
      sha256Hex(job.parent.ann),
    );

    const stored = await miningStore.getJob(userId, job.jobId);
    expect(stored?.job.parent).toMatchObject({ tick: node.selfTick, shift: 5 });
  });

  it("prefers the record tip even at the shift ceiling", async () => {
    clock = 8_100_000;
    const instance = await provider();
    const userId = newUser();
    const ann = new Uint8Array(ANN_BYTES).fill(0x11);
    const capped: AntTreeNode = {
      selfTick: 93_225_910,
      selfIndex: 1,
      parentTick: 93_225_800,
      parentIndex: 1,
      score: 10,
      shift: 6,
      childCount: 0,
      anchorTick: 93_225_900,
      depth: 1,
      nonce: "",
    };
    const headroom: AntTreeNode = {
      selfTick: 93_225_911,
      selfIndex: 2,
      parentTick: 93_225_800,
      parentIndex: 1,
      score: 400,
      shift: 5,
      childCount: 0,
      anchorTick: 93_225_900,
      depth: 1,
      nonce: "",
    };
    addTreeParent(instance, capped, ann);
    addTreeParent(instance, headroom, ann);

    const result = await source(instance).snapshotFor({ userId, rigId: "rig-headroom" });
    expect(result.job?.parent).toMatchObject({
      tick: capped.selfTick,
      index: capped.selfIndex,
      shift: 6,
      score: 10n,
    });
    if (result.job) rememberJob(result.job);
  });

  it("skips over-limit, full, and unsafe parents instead of falling back to root", async () => {
    clock = 8_200_000;
    const instance = await provider();
    const userId = newUser();
    const ann = new Uint8Array(ANN_BYTES).fill(0x22);
    addTreeParent(
      instance,
      {
        selfTick: 93_225_910,
        selfIndex: 1,
        parentTick: 1,
        parentIndex: 1,
        score: 100,
        shift: 7, // above the anchor shift limit (6)
        childCount: 0,
        anchorTick: 93_225_900,
        depth: 1,
        nonce: "",
      },
      ann,
    );
    let result = await source(instance).snapshotFor({ userId, rigId: "rig-unsafe" });
    expect(result.job).toBeNull();

    clock += 10;
    instance.state.tree.nodes = [];
    addTreeParent(
      instance,
      {
        selfTick: 93_225_912,
        selfIndex: 2,
        parentTick: 1,
        parentIndex: 1,
        score: 100,
        shift: 3,
        childCount: 1, // at the pool breadth cap
        anchorTick: 93_225_900,
        depth: 1,
        nonce: "",
      },
      ann,
    );
    result = await source(instance).snapshotFor({ userId, rigId: "rig-unsafe" });
    expect(result.job).toBeNull();

    // A malformed/mismatched parent ANN is not repaired and not replaced by
    // the root: no job is issued.
    clock += 10;
    instance.state.tree.nodes = [];
    const node: AntTreeNode = {
      selfTick: 93_225_913,
      selfIndex: 3,
      parentTick: 1,
      parentIndex: 1,
      score: 100,
      shift: 3,
      childCount: 0,
      anchorTick: 93_225_900,
      depth: 1,
      nonce: "",
    };
    addTreeParent(instance, node, ann);
    const entry = instance.state.parentAnns[`${node.selfTick}:${node.selfIndex}`];
    if (entry) entry.parentIndex = node.selfIndex + 99;
    result = await source(instance, { staleGraceMs: 0 }).snapshotFor({
      userId,
      rigId: "rig-unsafe",
    });
    expect(result.job).toBeNull();
  });

  it("fails closed when the provider tree has entries but none is usable", async () => {
    clock = 8_250_000;
    const instance = await provider();
    const userId = newUser();
    const ann = new Uint8Array(ANN_BYTES).fill(0x33);
    addTreeParent(
      instance,
      {
        selfTick: 93_225_910,
        selfIndex: 1,
        parentTick: 0,
        parentIndex: 4_294_967_295,
        score: 10,
        shift: 0,
        childCount: 0,
        anchorTick: 93_225_900,
        depth: 0, // the virtual root is never a stored parent
        nonce: "",
      },
      ann,
    );

    const result = await source(instance, { staleGraceMs: 0 }).snapshotFor({
      userId,
      rigId: "rig-malformed-tree",
    });
    expect(result.job).toBeNull();
    expect(result.epoch?.epoch).toBe(243);
  });

  it("serves a cached job for the stale grace but never issues a new one past its deadline", async () => {
    clock = 8_280_000;
    const instance = await provider();
    const userId = newUser();
    const jobSource = source(instance, {
      refreshIntervalMs: 1,
      staleGraceMs: 10_000,
      jobTtlMs: 100,
    });
    const first = await jobSource.snapshotFor({ userId, rigId: "rig-grace" });
    if (!first.job) throw new Error("expected initial job");
    rememberJob(first.job);

    // The provider goes away; its last snapshot is still inside the grace.
    // The fixture is a local plain object, so the schema-breaking write is safe.
    const brokenContext = instance.state.context as unknown as { mode: string };
    brokenContext.mode = "offline";

    // Inside the cached job's deadline the stale snapshot still serves it.
    clock += 50;
    const cached = await jobSource.snapshotFor({ userId, rigId: "rig-grace" });
    expect(cached.job?.jobId).toBe(first.job.jobId);

    // Past the cached job's deadline no new job is issued from stale state.
    clock += 450;
    const second = await jobSource.snapshotFor({ userId, rigId: "rig-grace" });
    expect(second.job).toBeNull();
    expect(second.epoch?.epoch).toBe(243);

    const rows = await db.select().from(jobs).where(eq(jobs.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(first.job.jobId);
  });

  it("rejects a stale anchor and a tree for the wrong identity", async () => {
    clock = 8_300_000;
    const instance = await provider();
    const userId = newUser();
    instance.state.context.tick =
      (instance.state.anchor.tick ?? 0) + instance.state.context.freshnessWindowTicks + 1;
    const result = await source(instance, { staleGraceMs: 0 }).snapshotFor({
      userId,
      rigId: "rig-stale-anchor",
    });
    expect(result.job).toBeNull();

    clock += 10;
    instance.state.context.tick = (instance.state.anchor.tick ?? 0) + 1;
    instance.state.treeIdentityOverride = "A".repeat(60);
    await expect(
      source(instance, { staleGraceMs: 0 }).snapshotFor({
        userId,
        rigId: "rig-wrong-tree",
      }),
    ).rejects.toBeInstanceOf(JobSourceUnavailableError);
  });

  it("retires an older epoch's managed job once the phase leaves mining", async () => {
    clock = 8_400_000;
    const instance = await provider();
    const userId = newUser();
    const jobSource = source(instance);
    const first = await jobSource.snapshotFor({ userId, rigId: "rig-phase" });
    if (!first.job) throw new Error("expected a mining job");
    rememberJob(first.job);

    setEpoch(instance.state, 244);
    if (instance.state.context.phase) instance.state.context.phase.name = "preparing";
    clock += 10;
    const second = await jobSource.snapshotFor({ userId, rigId: "rig-phase" });
    expect(second.job).toBeNull();
    expect(second.epoch?.epoch).toBe(244);

    const oldRow = await db.select().from(jobs).where(eq(jobs.id, first.job.jobId));
    expect(oldRow[0]?.cancelledAt).not.toBeNull();
    expect(oldRow[0]?.cancelReason).toBe("replaced");
  });

  it("bypasses the poll interval only for requestRefresh and reports fetch time", async () => {
    clock = 9_000_000;
    const instance = await provider();
    const userId = newUser();
    const jobSource = source(instance, { refreshIntervalMs: 60_000 });
    await jobSource.snapshotFor({ userId, rigId: "rig-refresh" });
    expect(jobSource.lastFetchedAt()).toBe(clock);
    const requestsAfterFirst = instance.server.requests.length;

    clock += 1_000;
    await jobSource.snapshotFor({ userId, rigId: "rig-refresh" });
    expect(instance.server.requests.length).toBe(requestsAfterFirst);
    expect(jobSource.lastFetchedAt()).toBe(9_000_000);

    jobSource.requestRefresh();
    clock += 1_000;
    await jobSource.snapshotFor({ userId, rigId: "rig-refresh" });
    expect(instance.server.requests.length).toBeGreaterThan(requestsAfterFirst);
    expect(jobSource.lastFetchedAt()).toBe(9_002_000);
  });

  it("fails closed when the scorer is not ready", async () => {
    clock = 7_000_000;
    const instance = await provider();
    const userId = newUser();
    const result = await source(instance, { scorerReady: async () => false }).snapshotFor({
      userId,
      rigId: "rig-scorer",
    });
    expect(result.job).toBeNull();
  });

  it("sweeps stale jobs once per refresh with a correlated mapping probe", async () => {
    clock = 11_000_000;
    const instance = await provider();
    const userId = newUser();
    const recorder = instrumentDatabase();
    const client = createProviderClient({
      baseUrl: instance.server.baseUrl,
      token: TOKEN,
      maxAttempts: 1,
      retryBaseDelayMs: 1,
      sleep: async () => {},
    });
    try {
      const jobSource = createProviderJobSource({
        client,
        artifactStore: taskArtifactStore,
        publicApiBaseUrl: "https://pool.test",
        leaseStore: new PostgresAssignmentLeaseStore(recorder.db),
        database: recorder.db,
        miningStore: new PostgresMiningStore(recorder.db),
        clock: () => clock,
        refreshIntervalMs: 1,
        staleGraceMs: 0,
        jobTtlMs: 60_000,
      });
      const result = await jobSource.snapshotFor({ userId, rigId: "rig-sweep" });
      expect(result.job).not.toBeNull();
      if (result.job) rememberJob(result.job);

      // One CASE statement retires every stale reason. The mapping is probed by
      // a correlated EXISTS instead of materialising all mapping ids.
      const sweeps = recorder.statements.filter((statement) =>
        statement.startsWith('update "jobs" set "cancelled_at" = $1, "cancel_reason" = case'),
      );
      expect(sweeps).toHaveLength(1);
      expect(sweeps[0]).toContain("exists (");
      expect(sweeps[0]).not.toContain(" in (select");
    } finally {
      await recorder.close();
    }
  });

  describe("engine job source", () => {
    it("uses the engine parent and walk params instead of the provider tree", async () => {
      clock = 9_000_000;
      const instance = await provider();
      const userId = newUser();
      const providerAnn = new Uint8Array(ANN_BYTES).fill(0x11);
      addTreeParent(
        instance,
        {
          selfTick: 93_225_910,
          selfIndex: 1,
          parentTick: 93_225_800,
          parentIndex: 1,
          score: 100,
          shift: 4,
          childCount: 0,
          anchorTick: 93_225_900,
          depth: 1,
          nonce: "ab".repeat(32),
        },
        providerAnn,
      );

      const engineAnn = new Uint8Array(ANN_BYTES).fill(0x44);
      const selection: EngineJobSelection = {
        parent: {
          tick: 93_225_920,
          index: 7,
          score: 77n,
          shift: 5,
          ann: engineAnn,
          depth: 3,
          childCount: 0,
          anchorTick: 93_225_900,
        },
        walk: {
          arms: [
            [10, 36, 50],
            [1, 0, 50],
          ],
          salt: 123_456_789n,
          cut: [1, 2],
          cutSteps: 4,
        },
      };
      const calls: EngineJobRequest[] = [];
      const result = await source(instance, {
        engine: engineHook(() => selection, calls),
      }).snapshotFor({ userId, rigId: "rig-engine" });

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        epoch: 243,
        userId,
        rigId: "rig-engine",
        lane: 0,
        shiftLimit: 6,
        anchorTick: instance.state.anchor.tick,
        initialTick: instance.state.context.initialTick ?? null,
      });

      const job = result.job;
      expect(job).not.toBeNull();
      if (!job) return;
      rememberJob(job);
      expect(job.parent).toMatchObject({ tick: 93_225_920, index: 7, score: 77n, shift: 5 });
      expect(Buffer.from(job.parent.ann).equals(Buffer.from(engineAnn))).toBe(true);
      expect(job.walk).toEqual(selection.walk);

      const payload = miningJobToPayload(job);
      expect(jobPayloadSchema.safeParse(payload).success).toBe(true);
      expect(payload.walk).toEqual({
        arms: [
          [10, 36, 50],
          [1, 0, 50],
        ],
        salt: "123456789",
        cut: [1, 2],
        cutSteps: 4,
      });
      expect(miningJobFromPayload(payload).walk).toEqual(selection.walk);
      assertServableJob(miningJobFromPayload(payload));

      const mapping = await db
        .select()
        .from(providerJobIdentities)
        .where(eq(providerJobIdentities.jobId, job.jobId));
      expect(mapping[0]).toMatchObject({
        parentTick: 93_225_920,
        parentIndex: 7,
        parentShift: 5,
        parentDepth: 3,
      });
      expect(calls[0]?.identity).toBe(mapping[0]?.identity);
      expect(bytesToHex(mapping[0]?.parentAnnSha256 ?? new Uint8Array())).toBe(
        sha256Hex(engineAnn),
      );

      const used = await db
        .select()
        .from(providerParentStates)
        .where(
          and(
            eq(providerParentStates.identity, mapping[0]?.identity ?? ""),
            eq(providerParentStates.epoch, 243),
            eq(providerParentStates.tick, 93_225_920),
            eq(providerParentStates.index, 7),
          ),
        );
      expect(used[0]?.issuedChildren).toBe(1);
    });

    it("uses an engine parent even when the provider tree would pick root", async () => {
      clock = 9_050_000;
      const instance = await provider();
      const userId = newUser();
      const engineAnn = new Uint8Array(ANN_BYTES).fill(0x33);
      const selection: EngineJobSelection = {
        parent: { tick: 93_225_921, index: 9, score: 200n, shift: 3, ann: engineAnn },
      };
      const result = await source(instance, {
        engine: engineHook(() => selection),
      }).snapshotFor({ userId, rigId: "rig-engine-root" });
      const job = result.job;
      expect(job).not.toBeNull();
      if (!job) return;
      rememberJob(job);
      expect(job.parent.tick).toBe(93_225_921);
      expect(job.parent.index).toBe(9);
      expect(job.parent.shift).toBe(3);
      expect(job.walk).toBeUndefined();
    });

    it("falls back to the provider parent when the engine is unavailable or invalid", async () => {
      clock = 9_100_000;
      const instance = await provider();
      const ann = new Uint8Array(ANN_BYTES).fill(0x22);
      const cases: {
        name: string;
        decide: (request: EngineJobRequest) => EngineJobSelection | null;
      }[] = [
        { name: "no selection", decide: () => null },
        {
          name: "thrown error",
          decide: () => {
            throw new Error("engine unavailable");
          },
        },
        {
          name: "parent above the shift limit",
          decide: () => ({
            parent: { tick: 0, index: 0, score: 1n, shift: 7, ann },
          }),
        },
      ];

      let index = 0;
      for (const entry of cases) {
        index += 1;
        const node: AntTreeNode = {
          selfTick: 93_225_900 + index * 2,
          selfIndex: index,
          parentTick: 93_225_800,
          parentIndex: 1,
          score: 120,
          shift: 3,
          childCount: 0,
          anchorTick: 93_225_890,
          depth: 1,
          nonce: "",
        };
        addTreeParent(instance, node, ann);
        const calls: EngineJobRequest[] = [];
        clock += 10;
        const result = await source(instance, {
          engine: engineHook(entry.decide, calls),
          leaseTtlMs: 1,
        }).snapshotFor({ userId: newUser(), rigId: `rig-fallback-${index}` });
        expect(result.job, entry.name).not.toBeNull();
        expect(result.job?.parent.tick, entry.name).toBe(node.selfTick);
        expect(result.job?.parent.index, entry.name).toBe(node.selfIndex);
        expect(result.job?.parent.shift, entry.name).toBe(3);
        expect(result.job?.walk, entry.name).toBeUndefined();
        expect(calls, entry.name).toHaveLength(1);
        if (result.job) rememberJob(result.job);
      }
    });

    it("reuses durable jobs without consulting the engine again", async () => {
      clock = 9_200_000;
      const instance = await provider();
      const userId = newUser();
      const calls: EngineJobRequest[] = [];
      const engineAnn = new Uint8Array(ANN_BYTES).fill(0x55);
      const selection: EngineJobSelection = {
        parent: { tick: 93_225_920, index: 4, score: 50n, shift: 2, ann: engineAnn },
        walk: {
          arms: [[10, 0, 1]],
          salt: 42n,
        },
      };
      const jobSource = source(instance, { engine: engineHook(() => selection, calls) });
      const first = await jobSource.snapshotFor({ userId, rigId: "rig-engine-reuse" });
      const firstJob = first.job;
      expect(firstJob).not.toBeNull();
      if (!firstJob) return;
      rememberJob(firstJob);
      expect(firstJob.walk).toEqual(selection.walk);
      expect(calls).toHaveLength(1);

      const second = await jobSource.snapshotFor({ userId, rigId: "rig-engine-reuse" });
      expect(second.job?.jobId).toBe(firstJob.jobId);
      expect(second.job?.walk).toEqual(selection.walk);
      expect(calls).toHaveLength(1);

      // A restarted source has no in-memory cache; the durable job wins and the
      // engine hook is never reached for it.
      clock += 10;
      const restartedCalls: EngineJobRequest[] = [];
      const restarted = await source(instance, {
        engine: engineHook(() => {
          throw new Error("engine down");
        }, restartedCalls),
      }).snapshotFor({ userId, rigId: "rig-engine-reuse" });
      expect(restarted.job?.jobId).toBe(firstJob.jobId);
      expect(restarted.job?.deadline).toBe(firstJob.deadline);
      expect(restarted.job?.walk).toBeUndefined();
      expect(restartedCalls).toHaveLength(0);
    });
  });
});
