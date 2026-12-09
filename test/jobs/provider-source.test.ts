import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { PostgresAssignmentLeaseStore } from "../../src/jobs/leases.ts";
import {
  createProviderJobSource,
  type ProviderJobSourceOptions,
} from "../../src/jobs/provider-source.ts";
import {
  providerIdentityLeases,
  providerJobIdentities,
  providerParentStates,
} from "../../src/jobs/schema.ts";
import { verifyGlyphTaskArtifact } from "../../src/jobs/task-artifact.ts";
import { taskArtifactStore } from "../../src/mining/artifacts.ts";
import { bytesToHex, sha256Hex } from "../../src/mining/hash.ts";
import { assertServableJob, miningJobToPayload } from "../../src/mining/job.ts";
import { jobs, taskArtifacts } from "../../src/mining/schema.ts";
import { miningStore } from "../../src/mining/store.ts";
import { JobSourceUnavailableError } from "../../src/mining/types.ts";
import { ANN_BYTES } from "../../src/protocol/constants.ts";
import { jobPayloadSchema } from "../../src/protocol/messages.ts";
import {
  type AntRootAnn,
  type AntTreeNode,
  createProviderClient,
} from "../../src/provider/index.ts";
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

describe("ProviderJobSource", () => {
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

  it("cancels jobs when the anchor rotates and reissues a new job id", async () => {
    clock = 3_000_000;
    const instance = await provider();
    const userId = newUser();
    const jobSource = source(instance);
    const first = await jobSource.snapshotFor({ userId, rigId: "rig-anchor" });
    expect(first.job).not.toBeNull();
    if (!first.job) return;
    rememberJob(first.job);

    const firstId = first.job.jobId;
    const anchorTick = instance.state.anchor.tick ?? 0;
    setAnchor(instance.state, anchorTick + 7);
    clock += 10;
    const second = await jobSource.snapshotFor({ userId, rigId: "rig-anchor" });
    expect(second.job?.jobId).not.toBe(firstId);
    expect(second.job?.anchor.tick).toBe(anchorTick + 7);
    if (second.job) rememberJob(second.job);

    const oldRow = await db.select().from(jobs).where(eq(jobs.id, firstId));
    expect(oldRow[0]?.cancelledAt).not.toBeNull();
    expect(oldRow[0]?.cancelReason).toBe("replaced");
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

  it("leases one identity per rig and queues deterministically when identities run out", async () => {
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
    expect(second.job).toBeNull();
    expect(second.epoch?.phase).toBe("mining");

    clock += 10;
    const repeat = await jobSource.snapshotFor({ userId, rigId: "rig-one" });
    expect(repeat.job?.jobId).toBe(first.job?.jobId);

    const leases = await db
      .select()
      .from(providerIdentityLeases)
      .where(eq(providerIdentityLeases.identity, TEST_IDENTITY));
    expect(leases).toHaveLength(1);
    expect(leases[0]?.rigId).toBe("rig-one");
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

  it("prefers a parent with shift headroom over a capped higher-shift node", async () => {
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
      tick: headroom.selfTick,
      index: headroom.selfIndex,
      shift: 5,
      score: 400n,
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
});
