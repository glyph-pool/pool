import type { Server } from "bun";
import { eq, inArray } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../db/client.ts";
import { user } from "../db/schema.ts";
import { rigTelemetry } from "../jobs/schema.ts";
import { accountModes, ledgerAuditEvents } from "../ledger/schema.ts";
import { getMode } from "../ledger/service.ts";
import {
  DEFAULT_SHARE_DEADLINE_GRACE_MS,
  decodeMessage,
  type Envelope,
  encodeMessage,
  encodeMessagePack,
  MAX_FRAME_BYTES,
  type MessageType,
  type PayloadByType,
  POOL_CAPABILITIES,
  ulid,
} from "../protocol/index.ts";
import { createRig, type RigIdentity } from "../rigs/index.ts";
import type { HandshakeAdmission } from "./admission.ts";
import {
  createMiningGateway,
  type GppSocketData,
  isMiningPath,
  type MiningGatewayOptions,
} from "./gateway.ts";
import { jobs, shares, verdicts } from "./schema.ts";
import { createMemoryShareQueue, type ShareQueue } from "./share-queue.ts";
import { createShareQueueWorker, type ShareQueueWorker } from "./share-worker.ts";
import { miningStore } from "./store.ts";
import {
  type EpochState,
  type JobSnapshot,
  type JobSource,
  type MiningJob,
  ScorerUnavailableError,
  type ShareScore,
  type ShareScorer,
  type ShareScoringInput,
  UnavailableShareScorer,
} from "./types.ts";

const describeWithBun = typeof Bun === "undefined" ? describe.skip : describe;

const DEFAULT_POOL_THRESHOLD = 4_350n;
const DEFAULT_SCORE = 4_350n;
const CLIENT_TIMEOUT_MS = 3_000;

/** Deterministic 32-byte full Qubic nonce used as `share.solution`. */
function solution(tag: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes[0] = tag;
  bytes[31] = 0xa5;
  return bytes;
}

function makeJob(overrides: Partial<MiningJob> = {}): MiningJob {
  const now = Date.now();
  return {
    jobId: ulid(now),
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
      ann: new Uint8Array(34_816).fill(3),
    },
    task: {
      topologyHash: new Uint8Array(32).fill(1),
      dataHash: new Uint8Array(32).fill(2),
      artifactUrl: "https://artifacts.example/gpp/v1/task.bin",
      artifactSha256: new Uint8Array(32).fill(4),
      sizeBytes: 1_024,
    },
    thresholds: { pool: DEFAULT_POOL_THRESHOLD, network: 1_000_000n },
    nonce: { min: 0n, max: 255n },
    algorithm: { id: "bpp9000", version: "1.0.0" },
    ...overrides,
  };
}

function makeJobSource(job: MiningJob | null): JobSource {
  const now = Date.now();
  const epochMiningSeed = new Uint8Array(32).fill(0x5c);
  return {
    async snapshotFor() {
      return {
        epoch: {
          epoch: job?.epoch ?? 243,
          phase: "mining",
          startsAt: now - 1_000,
          endsAt: now + 3_600_000,
        },
        job,
        difficulty: {
          pool: DEFAULT_POOL_THRESHOLD,
          network: 1_000_000n,
          effectiveFrom: now - 1_000,
        },
        epochMiningSeed,
        shiftLimit: 6,
      };
    },
  };
}

class CountingScorer implements ShareScorer {
  calls: ShareScoringInput[] = [];
  constructor(
    private readonly score: bigint = DEFAULT_SCORE,
    private readonly shift = 0,
    private readonly parent: { score: bigint; shift: number } = { score: 5_000n, shift: 0 },
  ) {}
  async scoreShare(input: ShareScoringInput) {
    this.calls.push(input);
    return { score: this.score, shift: this.shift, parent: this.parent };
  }
}

class UnavailableScorer implements ShareScorer {
  async scoreShare(): Promise<never> {
    throw new ScorerUnavailableError();
  }
}

class MutableJobSource implements JobSource {
  snapshot: JobSnapshot;
  calls = 0;
  constructor(snapshot: JobSnapshot) {
    this.snapshot = snapshot;
  }
  async snapshotFor(): Promise<JobSnapshot> {
    this.calls += 1;
    return this.snapshot;
  }
}

class GatedScorer implements ShareScorer {
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  calls = 0;
  async scoreShare(): Promise<ShareScore> {
    this.calls += 1;
    this.entered.resolve();
    await this.release.promise;
    return { score: DEFAULT_SCORE, shift: 0, parent: { score: 5_000n, shift: 0 } };
  }
}

class MalformedScorer implements ShareScorer {
  async scoreShare(): Promise<ShareScore> {
    return { score: 4_350 as unknown as bigint, shift: 0 };
  }
}

function makeSnapshot(job: MiningJob | null, overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  const now = Date.now();
  return {
    epoch: {
      epoch: job?.epoch ?? 243,
      phase: "mining",
      startsAt: now - 1_000,
      endsAt: now + 3_600_000,
    },
    job,
    difficulty: {
      pool: DEFAULT_POOL_THRESHOLD,
      network: 1_000_000n,
      effectiveFrom: now - 1_000,
    },
    epochMiningSeed: new Uint8Array(32).fill(0x5c),
    shiftLimit: 6,
    ...overrides,
  };
}

function makeEpoch(overrides: Partial<EpochState> = {}): EpochState {
  const now = Date.now();
  return {
    epoch: 243,
    phase: "mining",
    startsAt: now - 1_000,
    endsAt: now + 3_600_000,
    ...overrides,
  };
}

interface Waiter {
  type: MessageType;
  resolve: (envelope: Envelope) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class TestClient {
  readonly ws: WebSocket;
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly queue: Envelope[] = [];
  private readonly waiters: Waiter[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    const closeSignal = Promise.withResolvers<{ code: number; reason: string }>();
    this.closed = closeSignal.promise;
    ws.onclose = (event) => closeSignal.resolve({ code: event.code, reason: event.reason });
    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const envelope = decodeMessage(new Uint8Array(event.data)).envelope;
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.type === envelope.type);
      if (waiterIndex === -1) {
        this.queue.push(envelope);
        return;
      }
      const [waiter] = this.waiters.splice(waiterIndex, 1);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(envelope);
      }
    };
  }

  static async connect(port: number): Promise<TestClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/gpp/v1`);
    const client = new TestClient(ws);
    clients.push(ws);
    const opened = Promise.withResolvers<void>();
    ws.onopen = () => opened.resolve();
    ws.onerror = () => opened.reject(new Error("websocket failed to open"));
    await opened.promise;
    return client;
  }

  send<T extends MessageType>(type: T, payload: PayloadByType[T]): void {
    const ts = Date.now();
    this.ws.send(encodeMessage({ v: 1, type, id: ulid(ts), ts, payload } as Envelope));
  }

  sendRaw(bytes: Uint8Array): void {
    this.ws.send(bytes);
  }

  rawEnvelope(type: string, payload: unknown): Uint8Array {
    const ts = Date.now();
    return encodeMessagePack({ v: 1, type, id: ulid(ts), ts, payload });
  }

  nextType(type: MessageType, timeoutMs = CLIENT_TIMEOUT_MS): Promise<Envelope> {
    const queuedIndex = this.queue.findIndex((envelope) => envelope.type === type);
    if (queuedIndex !== -1) {
      const [queued] = this.queue.splice(queuedIndex, 1);
      if (queued) return Promise.resolve(queued);
    }

    const waiter = Promise.withResolvers<Envelope>();
    const timer = setTimeout(() => {
      const index = this.waiters.findIndex((entry) => entry.timer === timer);
      if (index !== -1) this.waiters.splice(index, 1);
      waiter.reject(new Error(`timed out waiting for ${type}`));
    }, timeoutMs);
    this.waiters.push({ type, resolve: waiter.resolve, reject: waiter.reject, timer });
    return waiter.promise;
  }

  async close(): Promise<void> {
    this.ws.close();
    await this.closed;
  }
}

const clients: WebSocket[] = [];
const servers: Server<GppSocketData>[] = [];
const workers: ShareQueueWorker[] = [];
const userIds: string[] = [];
const rigIds: string[] = [];

type HarnessOptions = MiningGatewayOptions & { scorer?: ShareScorer };

async function startHarness(options: HarnessOptions) {
  const { scorer, ...gatewayOptions } = options;
  const queue: ShareQueue | null =
    gatewayOptions.shareQueue === undefined ? createMemoryShareQueue() : gatewayOptions.shareQueue;
  const gateway = createMiningGateway({ ...gatewayOptions, shareQueue: queue });
  if (queue !== null) {
    const worker = createShareQueueWorker({
      queue,
      store: gatewayOptions.store ?? miningStore,
      scorer: scorer ?? new UnavailableShareScorer(),
      sink: gateway,
      concurrency: 4,
      shareDeadlineGraceMs: gatewayOptions.shareDeadlineGraceMs ?? DEFAULT_SHARE_DEADLINE_GRACE_MS,
      ...(gatewayOptions.now === undefined ? {} : { now: gatewayOptions.now }),
      retryDelayMs: 0,
      log: () => {},
      logError: () => {},
    });
    worker.start();
    workers.push(worker);
  }
  const server = Bun.serve({
    port: 0,
    fetch(request, bunServer) {
      const url = new URL(request.url);
      if (isMiningPath(url.pathname)) {
        return gateway.handleUpgrade(request, bunServer);
      }
      return new Response("not found", { status: 404 });
    },
    websocket: gateway.websocket,
  });
  servers.push(server);
  return { server, gateway, port: server.port ?? 0 };
}

async function createIdentity(): Promise<{ userId: string; rigId: string; token: string }> {
  const userId = uuidv7();
  const suffix = userId.replaceAll("-", "").slice(0, 18);
  await db.insert(user).values({
    id: userId,
    name: `rig-test-${suffix}`,
    email: `t_${suffix}@id.glyph-pool.invalid`,
    username: `t_${suffix}`,
  });
  const issued = await createRig(userId, "test-rig");
  userIds.push(userId);
  rigIds.push(issued.rig.id);
  return { userId, rigId: issued.rig.id, token: issued.token };
}

function helloPayload(
  token: string,
  capabilities: string[] = [...POOL_CAPABILITIES],
  lane?: number,
) {
  return {
    ...(lane === undefined ? {} : { lane }),
    protocolVersion: "1.0.0",
    client: {
      name: "glyph-tui",
      version: "0.1.0",
      platform: "linux" as const,
      arch: "x86_64" as const,
    },
    capabilities,
    auth: { rigToken: token },
  };
}

async function openReady(
  port: number,
  token: string,
  capabilities: string[] = [...POOL_CAPABILITIES],
  lane?: number,
) {
  const client = await TestClient.connect(port);
  client.send("hello", helloPayload(token, capabilities, lane));
  const welcome = await client.nextType("welcome");
  const epoch = await client.nextType("epoch");
  const job = await client.nextType("job");
  await client.nextType("difficulty");
  if (capabilities.includes("gpp/credit-1")) await client.nextType("credit");
  const jobId = (job.payload as { jobId: string }).jobId;
  return { client, welcome, epoch, job, jobId };
}

afterEach(async () => {
  for (const worker of workers.splice(0)) worker.stop();
  for (const ws of clients.splice(0)) {
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
  const cleanedUserIds = userIds.splice(0);
  const cleanedRigIds = rigIds.splice(0);
  const subjectIds = [...cleanedUserIds, ...cleanedRigIds];
  if (subjectIds.length > 0) {
    await db.delete(accountModes).where(inArray(accountModes.subjectId, subjectIds));
    await db.delete(ledgerAuditEvents).where(inArray(ledgerAuditEvents.targetId, subjectIds));
  }
  for (const userId of cleanedUserIds) {
    await db.delete(shares).where(eq(shares.userId, userId));
    await db.delete(jobs).where(eq(jobs.userId, userId));
    await db.delete(user).where(eq(user.id, userId));
  }
});

afterAll(async () => {
  await closeDatabase();
});

describeWithBun("GPP/1 gateway authentication", () => {
  it("rejects an unknown rig token before welcome", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    client.sendRaw(
      client.rawEnvelope("hello", helloPayload("gpr_not_a_real_token", ["gpp/resume-1"])),
    );

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "AUTH_INVALID", retryable: false });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4001 });
    expect(await client.closed).toMatchObject({ code: 4001 });
  });

  it("requires a rig token in hello", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    const ts = Date.now();
    client.sendRaw(
      encodeMessagePack({
        v: 1,
        type: "hello",
        id: ulid(ts),
        ts,
        payload: {
          protocolVersion: "1.0.0",
          client: { name: "glyph-tui", version: "0.1.0", platform: "linux" },
          capabilities: [],
          auth: {},
        },
      }),
    );

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "AUTH_REQUIRED", retryable: false });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4000 });
  });

  it("rejects data before hello", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    client.send("ping", { nonce: 1 });

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "PROTOCOL_VIOLATION" });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4004 });
  });

  it("rejects an unsupported protocol major", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    client.sendRaw(
      client.rawEnvelope("hello", {
        ...helloPayload(identity.token),
        protocolVersion: "2.0.0",
      }),
    );

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "VERSION_UNSUPPORTED" });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4003 });
  });
});

describeWithBun("GPP/1 accounting mode", () => {
  it("records the chosen mode for the authenticated rig before welcome", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", { ...helloPayload(identity.token), accountingMode: "solo" });

    const welcome = await client.nextType("welcome");
    expect(welcome.payload).toMatchObject({ rigId: identity.rigId, userId: identity.userId });
    expect(await getMode("rig", identity.rigId)).toBe("solo");

    const audits = await db
      .select()
      .from(ledgerAuditEvents)
      .where(eq(ledgerAuditEvents.targetId, identity.rigId));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: "user",
      actorId: identity.userId,
      action: "accounting.mode.set",
      targetType: "rig",
      targetId: identity.rigId,
      metadata: { mode: "solo" },
    });
  });

  it("rejects an unknown mode without creating a mode row", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    client.sendRaw(
      client.rawEnvelope("hello", {
        ...helloPayload(identity.token),
        accountingMode: "mixed",
      }),
    );

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "INVALID_PAYLOAD" });
    expect(await getMode("rig", identity.rigId)).toBeNull();

    client.send("hello", helloPayload(identity.token));
    expect(await client.nextType("welcome")).toBeDefined();
  });
});

describeWithBun("GPP/1 gateway session", () => {
  it("negotiates welcome and pushes epoch, job and difficulty", async () => {
    const identity = await createIdentity();
    const job = makeJob();
    const harness = await startHarness({
      jobSource: makeJobSource(job),
      scorer: new CountingScorer(),
    });
    const { welcome, epoch, job: jobEnvelope } = await openReady(harness.port, identity.token);

    expect(welcome.payload).toMatchObject({
      protocolVersion: "1.0.0",
      resumed: false,
      rigId: identity.rigId,
      userId: identity.userId,
      limits: { maxFrameBytes: 262_144, maxInflightShares: 8, shareDeadlineGraceMs: 2_000 },
    });
    expect((welcome.payload as { capabilities: string[] }).capabilities).toEqual([
      ...POOL_CAPABILITIES,
    ]);
    expect((welcome.payload as { resumeToken?: string }).resumeToken).toEqual(expect.any(String));
    expect(epoch.payload).toMatchObject({ epoch: 243, phase: "mining" });

    const jobPayload = jobEnvelope.payload as {
      jobId: string;
      parent: { ann: Uint8Array };
      nonce: { min: string; max: string };
    };
    expect(jobPayload.jobId).toBe(job.jobId);
    expect(jobPayload.parent.ann.byteLength).toBe(34_816);
    expect(jobPayload.nonce).toEqual({ min: "0", max: "255" });
  });

  it("holds one session per GPU lane for the same rig", async () => {
    const identity = await createIdentity();
    const lane0 = makeJob();
    const lane1 = makeJob();
    const lanes: number[] = [];
    const jobSource: JobSource = {
      async snapshotFor(_identity, lane = 0) {
        lanes.push(lane);
        return makeSnapshot(lane === 0 ? lane0 : lane1);
      },
    };
    const harness = await startHarness({
      jobSource,
      scorer: new CountingScorer(),
    });

    const first = await openReady(harness.port, identity.token, [...POOL_CAPABILITIES], 0);
    const second = await openReady(harness.port, identity.token, [...POOL_CAPABILITIES], 1);

    expect(first.jobId).toBe(lane0.jobId);
    expect(second.jobId).toBe(lane1.jobId);
    expect(lanes).toContain(0);
    expect(lanes).toContain(1);
  });

  it("auto-assigns one lane per GPU session", async () => {
    const identity = await createIdentity();
    const lane0 = makeJob();
    const lane1 = makeJob();
    const lanes: number[] = [];
    const jobSource: JobSource = {
      async snapshotFor(_identity, lane = 0) {
        lanes.push(lane);
        return makeSnapshot(lane === 0 ? lane0 : lane1);
      },
    };
    const harness = await startHarness({
      jobSource,
      scorer: new CountingScorer(),
    });

    const first = await openReady(harness.port, identity.token);
    const second = await openReady(harness.port, identity.token);

    expect(first.jobId).toBe(lane0.jobId);
    expect(second.jobId).toBe(lane1.jobId);
    expect(lanes).toContain(0);
    expect(lanes).toContain(1);
  });

  it("keeps two rigs for the same user connected on lane 0", async () => {
    const identity = await createIdentity();
    const second = await createRig(identity.userId, "second-rig");
    rigIds.push(second.rig.id);
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });

    const first = await openReady(harness.port, identity.token);
    const other = await openReady(harness.port, second.token);

    first.client.send("ping", { nonce: 11 });
    other.client.send("ping", { nonce: 12 });
    expect((await first.client.nextType("pong")).payload).toMatchObject({ nonce: 11 });
    expect((await other.client.nextType("pong")).payload).toMatchObject({ nonce: 12 });
  });

  it("answers application pings", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", helloPayload(identity.token, []));
    await client.nextType("welcome");
    await client.nextType("epoch");
    await client.nextType("job");
    await client.nextType("difficulty");
    client.send("ping", { nonce: 7 });
    const pong = await client.nextType("pong");
    expect(pong.payload).toMatchObject({ nonce: 7, serverTime: expect.any(Number) });
  });

  it("keeps the session alive after a malformed share payload", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const { client, job } = await openReady(harness.port, identity.token);
    const jobPayload = job.payload as { jobId: string };
    const ts = Date.now();
    const envelopeId = ulid(ts);
    client.sendRaw(
      encodeMessagePack({
        v: 1,
        type: "share",
        id: envelopeId,
        ts,
        payload: {
          shareId: uuidv7(),
          jobId: jobPayload.jobId,
          nonce: "01",
          solution: solution(1),
        },
      }),
    );

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "INVALID_PAYLOAD", ref: envelopeId });
    client.send("ping", { nonce: 1 });
    expect(await client.nextType("pong")).toMatchObject({ type: "pong" });
  });

  it("reports unknown types without closing", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const { client } = await openReady(harness.port, identity.token);
    client.sendRaw(client.rawEnvelope("mystery", { anything: true }));

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "UNKNOWN_TYPE" });
    client.send("ping", { nonce: 2 });
    expect(await client.nextType("pong")).toMatchObject({ type: "pong" });
  });

  it("closes on a text frame with 1003", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    client.ws.send("not a binary frame");
    expect(await client.closed).toMatchObject({ code: 1003 });
  });

  it("closes with 1009 at the transport cap before decoding an oversized frame", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.sendRaw(new Uint8Array(MAX_FRAME_BYTES + 1));
    expect(await client.closed).toMatchObject({ code: 1009 });
  });
});

describeWithBun("GPP/1 shares", () => {
  async function readyWithJob(
    score = DEFAULT_SCORE,
    job = makeJob(),
    shift = 0,
    parent = { score: 5_000n, shift: 0 },
  ) {
    const identity = await createIdentity();
    const scorer = new CountingScorer(score, shift, parent);
    const harness = await startHarness({ jobSource: makeJobSource(job), scorer });
    const { client, jobId } = await openReady(harness.port, identity.token);
    return { identity, scorer, harness, client, job, jobId };
  }

  it("returns a provisional pool verdict, then replays it as a duplicate", async () => {
    const { identity, scorer, client, jobId } = await readyWithJob();
    const shareId = uuidv7();
    const share = {
      shareId,
      jobId,
      nonce: "1",
      solution: solution(2),
    };

    client.send("share", share);
    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "pool",
      final: false,
      duplicate: false,
      score: DEFAULT_SCORE.toString(),
    });
    expect(verdict.payload).not.toHaveProperty("credit");

    const credit = await client.nextType("credit");
    expect(credit.payload).toMatchObject({
      epoch: 243,
      acceptedShares: 0,
      creditedScore: "0",
      pendingScore: "0",
      unit: "score",
    });

    client.send("share", { ...share, nonce: "1" });
    const duplicate = await client.nextType("verdict");
    expect(duplicate.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "pool",
      final: false,
      duplicate: true,
      score: DEFAULT_SCORE.toString(),
    });
    expect(scorer.calls).toHaveLength(1);
    expect(scorer.calls[0]?.epochMiningSeed).toEqual(new Uint8Array(32).fill(0x5c));
    expect(scorer.calls[0]?.job.seed).toEqual(new Uint8Array(32).fill(9));

    const stored = await miningStore.findShareByClientId(identity.userId, shareId);
    expect(stored?.verdicts).toHaveLength(1);
  });

  it("does not deduplicate distinct solutions sharing a nonce hint", async () => {
    const { scorer, client, jobId } = await readyWithJob();
    client.send("share", { shareId: uuidv7(), jobId, nonce: "5", solution: solution(3) });
    await client.nextType("verdict");
    client.send("share", { shareId: uuidv7(), jobId, nonce: "5", solution: solution(4) });
    const second = await client.nextType("verdict");
    expect(second.payload).toMatchObject({ status: "accepted", stage: "pool", final: false });
    expect(scorer.calls).toHaveLength(2);
  });

  it("rejects a different shareId with the same solution", async () => {
    const { client, jobId } = await readyWithJob();
    const duplicate = solution(5);
    client.send("share", { shareId: uuidv7(), jobId, nonce: "5", solution: duplicate });
    await client.nextType("verdict");

    client.send("share", { shareId: uuidv7(), jobId, nonce: "6", solution: duplicate });
    const stale = await client.nextType("verdict");
    expect(stale.payload).toMatchObject({
      status: "stale",
      stage: "pool",
      final: true,
      duplicate: false,
      reasonCode: "SHARE_DUPLICATE",
    });
    expect(stale.payload).not.toHaveProperty("score");
    expect(stale.payload).not.toHaveProperty("credit");
  });

  it("rejects a solution whose error count exceeds the pool threshold", async () => {
    const { client, jobId } = await readyWithJob(DEFAULT_POOL_THRESHOLD + 1n);
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "9", solution: solution(7) });

    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "rejected",
      stage: "pool",
      final: true,
      duplicate: false,
      reasonCode: "SCORE_ABOVE_THRESHOLD",
      score: (DEFAULT_POOL_THRESHOLD + 1n).toString(),
    });
    expect(verdict.payload).not.toHaveProperty("credit");
  });

  it("accepts an advanced shift above the frame-0 threshold and records it", async () => {
    const { client, jobId } = await readyWithJob(DEFAULT_POOL_THRESHOLD + 500n, makeJob(), 3, {
      score: 5_000n,
      shift: 0,
    });
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "10", solution: solution(8) });

    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "pool",
      final: false,
      shift: 3,
      score: (DEFAULT_POOL_THRESHOLD + 500n).toString(),
    });
  });

  it("does not reject a child for not beating its parent on the same task data", async () => {
    const { client, jobId } = await readyWithJob(4_000n, makeJob(), 0, { score: 4_000n, shift: 0 });
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "11", solution: solution(9) });

    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "pool",
      final: false,
      shift: 0,
    });
  });

  it("rejects a claimed child that cannot beat the miner's parent proof before scoring", async () => {
    const identity = await createIdentity();
    const queue = createMemoryShareQueue();
    let enqueued = 0;
    const enqueue = queue.enqueue.bind(queue);
    queue.enqueue = async (task) => {
      enqueued += 1;
      await enqueue(task);
    };
    const scorer = new CountingScorer();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer,
      shareQueue: queue,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    const shareId = uuidv7();

    client.send("share", {
      shareId,
      jobId,
      nonce: "12",
      solution: solution(10),
      score: "4000",
      shift: 3,
      parentError: "5000",
      parentShift: 4,
    });

    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "rejected",
      stage: "pool",
      final: true,
      duplicate: false,
      reasonCode: "PARENT_NOT_BEATEN",
      score: "4000",
      shift: 3,
    });
    expect(verdict.payload).not.toHaveProperty("credit");
    expect(enqueued).toBe(0);
    expect(scorer.calls).toHaveLength(0);
  });

  it("rejects a claimed child that only ties its re-rated parent", async () => {
    const identity = await createIdentity();
    const queue = createMemoryShareQueue();
    let enqueued = 0;
    const enqueue = queue.enqueue.bind(queue);
    queue.enqueue = async (task) => {
      enqueued += 1;
      await enqueue(task);
    };
    const scorer = new CountingScorer();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer,
      shareQueue: queue,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);

    client.send("share", {
      shareId: uuidv7(),
      jobId,
      nonce: "13",
      solution: solution(11),
      score: "5000",
      shift: 4,
      parentError: "5000",
      parentShift: 4,
    });

    expect((await client.nextType("verdict")).payload).toMatchObject({
      status: "rejected",
      final: true,
      reasonCode: "PARENT_NOT_BEATEN",
    });
    expect(enqueued).toBe(0);
    expect(scorer.calls).toHaveLength(0);
  });

  it("admits and re-scores a claimed child that beats the miner's parent proof", async () => {
    const identity = await createIdentity();
    const queue = createMemoryShareQueue();
    let enqueued = 0;
    const enqueue = queue.enqueue.bind(queue);
    queue.enqueue = async (task) => {
      enqueued += 1;
      await enqueue(task);
    };
    const scorer = new CountingScorer();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer,
      shareQueue: queue,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    const shareId = uuidv7();

    client.send("share", {
      shareId,
      jobId,
      nonce: "14",
      solution: solution(12),
      score: "4000",
      shift: 4,
      parentError: "5000",
      parentShift: 4,
    });

    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "pool",
      final: false,
      score: DEFAULT_SCORE.toString(),
    });
    expect(enqueued).toBe(1);
    expect(scorer.calls).toHaveLength(1);
  });

  it("keeps legacy admission when the parent proof is absent", async () => {
    const identity = await createIdentity();
    const queue = createMemoryShareQueue();
    let enqueued = 0;
    const enqueue = queue.enqueue.bind(queue);
    queue.enqueue = async (task) => {
      enqueued += 1;
      await enqueue(task);
    };
    const scorer = new CountingScorer();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer,
      shareQueue: queue,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);

    client.send("share", {
      shareId: uuidv7(),
      jobId,
      nonce: "15",
      solution: solution(13),
      score: "4000",
      shift: 1,
    });

    expect((await client.nextType("verdict")).payload).toMatchObject({
      status: "accepted",
      stage: "pool",
      final: false,
    });
    expect(enqueued).toBe(1);
    expect(scorer.calls).toHaveLength(1);
  });

  it("fails closed when the durable queue is unavailable", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      shareQueue: null,
      refreshIntervalMs: 0,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "31", solution: solution(52) });

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({
      code: "SCORER_UNAVAILABLE",
      retryable: true,
      retryAfterMs: 1_000,
    });
    await expect(client.nextType("verdict", 250)).rejects.toThrow(/timed out/);
    expect(await miningStore.findShareByClientId(identity.userId, shareId)).toBeNull();
  });

  it("returns a typed unavailable error and writes no share when the scorer is down", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new UnavailableScorer(),
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "2", solution: solution(8) });

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({
      code: "SCORER_UNAVAILABLE",
      retryable: true,
      retryAfterMs: 1_000,
    });
    expect(await miningStore.findShareByClientId(identity.userId, shareId)).toBeNull();
  });

  it("returns a stale verdict for an expired job", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const expiring = makeJob({
      issuedAt: clock.value - 1_000,
      deadline: clock.value + 500,
    });
    const harness = await startHarness({
      jobSource: makeJobSource(expiring),
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    clock.value = expiring.deadline + 2_001;

    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "3", solution: solution(9) });

    const stale = await client.nextType("verdict");
    expect(stale.payload).toMatchObject({
      shareId,
      status: "stale",
      stage: "pool",
      final: true,
      duplicate: false,
      reasonCode: "DEADLINE_PASSED",
    });
    expect(stale.payload).not.toHaveProperty("credit");
  });

  it("rejects shares for an unknown job", async () => {
    const { client } = await readyWithJob();
    client.send("share", {
      shareId: uuidv7(),
      jobId: ulid(),
      nonce: "4",
      solution: solution(10),
    });
    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "JOB_UNKNOWN" });
    await expect(client.nextType("verdict", 250)).rejects.toThrow(/timed out/);
  });

  it("does not send a provisional verdict when two-stage is not granted", async () => {
    const identity = await createIdentity();
    const scorer = new CountingScorer();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer,
    });
    const { client, jobId } = await openReady(harness.port, identity.token, ["gpp/credit-1"]);
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "6", solution: solution(11) });

    // The accepted share is pending, and without two-stage the pool stays
    // silent until the provider-final verdict (one verdict per share).
    await expect(client.nextType("error", 250)).rejects.toThrow(/timed out/);
    await expect(client.nextType("verdict", 250)).rejects.toThrow(/timed out/);
    expect(scorer.calls).toHaveLength(1);

    // A retransmission of the still-pending share must not leak the provisional
    // pool verdict that this session never negotiated.
    client.send("share", { shareId, jobId, nonce: "6", solution: solution(11) });
    await expect(client.nextType("verdict", 250)).rejects.toThrow(/timed out/);
    expect(scorer.calls).toHaveLength(1);
  });
});

describeWithBun("GPP/1 resume", () => {
  it("resumes the session, replays verdicts and consumes the token", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const { client, welcome, job } = await openReady(harness.port, identity.token);
    const resumeToken = (welcome.payload as { resumeToken?: string }).resumeToken;
    expect(resumeToken).toBeTruthy();
    if (!resumeToken) throw new Error("welcome did not include a resume token");
    const sessionId = (welcome.payload as { sessionId: string }).sessionId;
    const jobId = (job.payload as { jobId: string }).jobId;

    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "8", solution: solution(12) });
    await client.nextType("verdict");

    await client.close();

    const resumedClient = await TestClient.connect(harness.port);
    resumedClient.send("hello", {
      ...helloPayload(identity.token),
      resume: { token: resumeToken },
    });
    const resumedWelcome = await resumedClient.nextType("welcome");
    expect(resumedWelcome.payload).toMatchObject({
      resumed: true,
      sessionId,
      rigId: identity.rigId,
      userId: identity.userId,
    });
    const replayed = await resumedClient.nextType("verdict");
    expect(replayed.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "pool",
      final: false,
      duplicate: true,
    });
    await resumedClient.nextType("epoch");
    await resumedClient.nextType("job");
    await resumedClient.nextType("difficulty");
    await resumedClient.close();

    const thirdClient = await TestClient.connect(harness.port);
    thirdClient.send("hello", {
      ...helloPayload(identity.token),
      resume: { token: resumeToken },
    });
    const error = await thirdClient.nextType("error");
    expect(error.payload).toMatchObject({ code: "RESUME_UNKNOWN" });
    const close = await thirdClient.nextType("close");
    expect(close.payload).toMatchObject({ code: 4008 });
  });

  it("starts the resume window when the connection closes, not when it opened", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const { client, welcome } = await openReady(harness.port, identity.token);
    const resumeToken = (welcome.payload as { resumeToken?: string }).resumeToken;
    const sessionId = (welcome.payload as { sessionId: string }).sessionId;
    if (!resumeToken) throw new Error("welcome did not include a resume token");

    // A long-lived session must remain resumable: the five-minute token TTL
    // begins at disconnect, not at welcome. The client's close event is
    // delivered after the server processed the Close frame.
    clock.value += 60 * 60_000;
    await client.close();

    const resumedClient = await TestClient.connect(harness.port);
    resumedClient.send("hello", {
      ...helloPayload(identity.token),
      resume: { token: resumeToken },
    });
    const resumedWelcome = await resumedClient.nextType("welcome");
    expect(resumedWelcome.payload).toMatchObject({ resumed: true, sessionId });
    await resumedClient.close();
  });
});

describeWithBun("GPP/1 job lifecycle", () => {
  it("retires a superseded job with job_cancel and serves the replacement", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const epoch = makeEpoch({ startsAt: clock.value - 1_000, endsAt: clock.value + 3_600_000 });
    const first = makeJob({ issuedAt: clock.value - 1_000, deadline: clock.value + 60_000 });
    const source = new MutableJobSource(makeSnapshot(first, { epoch }));
    const harness = await startHarness({
      jobSource: source,
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    expect(jobId).toBe(first.jobId);

    const second = makeJob({ issuedAt: clock.value, deadline: clock.value + 60_000 });
    source.snapshot = makeSnapshot(second, { epoch });
    await harness.gateway.refreshSessions();

    const cancel = await client.nextType("job_cancel");
    expect(cancel.payload).toMatchObject({
      jobId: first.jobId,
      reason: "replaced",
      replacementJobId: second.jobId,
    });
    const replacement = await client.nextType("job");
    expect((replacement.payload as { jobId: string }).jobId).toBe(second.jobId);
    await expect(client.nextType("epoch", 250)).rejects.toThrow(/timed out/);

    client.send("share", {
      shareId: uuidv7(),
      jobId: first.jobId,
      nonce: "1",
      solution: solution(20),
    });
    const stale = await client.nextType("verdict");
    expect(stale.payload).toMatchObject({ status: "stale", final: true, reasonCode: "JOB_STALE" });

    client.send("share", {
      shareId: uuidv7(),
      jobId: second.jobId,
      nonce: "2",
      solution: solution(21),
    });
    const accepted = await client.nextType("verdict");
    expect(accepted.payload).toMatchObject({ status: "accepted", stage: "pool", final: false });
  });

  it("retires the current job when the epoch stops mining", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const epoch = makeEpoch({ startsAt: clock.value - 1_000, endsAt: clock.value + 3_600_000 });
    const first = makeJob({ issuedAt: clock.value - 1_000, deadline: clock.value + 60_000 });
    const source = new MutableJobSource(makeSnapshot(first, { epoch }));
    const harness = await startHarness({
      jobSource: source,
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);

    source.snapshot = makeSnapshot(null, { epoch: { ...epoch, phase: "closing" } });
    await harness.gateway.refreshSessions();

    const cancel = await client.nextType("job_cancel");
    expect(cancel.payload).toMatchObject({ jobId: first.jobId, reason: "epoch_closed" });
    const closing = await client.nextType("epoch");
    expect(closing.payload).toMatchObject({ epoch: 243, phase: "closing" });
    await expect(client.nextType("job", 250)).rejects.toThrow(/timed out/);

    client.send("share", {
      shareId: uuidv7(),
      jobId: first.jobId,
      nonce: "3",
      solution: solution(22),
    });
    const stale = await client.nextType("verdict");
    expect(stale.payload).toMatchObject({ status: "stale", final: true, reasonCode: "JOB_STALE" });
  });

  it("keeps a still-valid job across a transient provider withdrawal", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const epoch = makeEpoch({ startsAt: clock.value - 1_000, endsAt: clock.value + 3_600_000 });
    const first = makeJob({ issuedAt: clock.value - 1_000, deadline: clock.value + 60_000 });
    const source = new MutableJobSource(makeSnapshot(first, { epoch }));
    const harness = await startHarness({
      jobSource: source,
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);

    source.snapshot = makeSnapshot(null, { epoch });
    await harness.gateway.refreshSessions();
    await expect(client.nextType("job_cancel", 250)).rejects.toThrow(/timed out/);

    client.send("share", {
      shareId: uuidv7(),
      jobId: first.jobId,
      nonce: "4",
      solution: solution(23),
    });
    const accepted = await client.nextType("verdict");
    expect(accepted.payload).toMatchObject({ status: "accepted", stage: "pool", final: false });

    // The job is retired once the transit grace after its deadline has passed;
    // shares received after that point report the deadline miss.
    clock.value = first.deadline + 2_001;
    await harness.gateway.refreshSessions();

    const cancel = await client.nextType("job_cancel");
    expect(cancel.payload).toMatchObject({ jobId: first.jobId, reason: "expired" });
    client.send("share", {
      shareId: uuidv7(),
      jobId: first.jobId,
      nonce: "5",
      solution: solution(24),
    });
    const stale = await client.nextType("verdict");
    expect(stale.payload).toMatchObject({
      status: "stale",
      final: true,
      reasonCode: "DEADLINE_PASSED",
    });
  });

  it("retires a job the provider keeps advertising after its deadline", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const epoch = makeEpoch({ startsAt: clock.value - 1_000, endsAt: clock.value + 3_600_000 });
    const first = makeJob({ issuedAt: clock.value - 1_000, deadline: clock.value + 60_000 });
    const source = new MutableJobSource(makeSnapshot(first, { epoch }));
    const harness = await startHarness({
      jobSource: source,
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);

    clock.value = first.deadline + 2_001;
    await harness.gateway.refreshSessions();
    const cancel = await client.nextType("job_cancel");
    expect(cancel.payload).toMatchObject({ jobId: first.jobId, reason: "expired" });

    // The expired job is not re-advertised on the next snapshot, and the
    // cancellation is announced only once.
    await harness.gateway.refreshSessions();
    await expect(client.nextType("job", 150)).rejects.toThrow(/timed out/);
    await expect(client.nextType("job_cancel", 150)).rejects.toThrow(/timed out/);
  });

  it("retires a job the provider keeps advertising when the epoch stops mining", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const epoch = makeEpoch({ startsAt: clock.value - 1_000, endsAt: clock.value + 3_600_000 });
    const first = makeJob({ issuedAt: clock.value - 1_000, deadline: clock.value + 60_000 });
    const source = new MutableJobSource(makeSnapshot(first, { epoch }));
    const harness = await startHarness({
      jobSource: source,
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);

    source.snapshot = makeSnapshot(first, { epoch: { ...epoch, phase: "closing" } });
    await harness.gateway.refreshSessions();
    const cancel = await client.nextType("job_cancel");
    expect(cancel.payload).toMatchObject({ jobId: first.jobId, reason: "epoch_closed" });
    const closing = await client.nextType("epoch");
    expect(closing.payload).toMatchObject({ epoch: 243, phase: "closing" });

    client.send("share", {
      shareId: uuidv7(),
      jobId: first.jobId,
      nonce: "5",
      solution: solution(30),
    });
    const stale = await client.nextType("verdict");
    expect(stale.payload).toMatchObject({
      status: "stale",
      final: true,
      reasonCode: "JOB_STALE",
    });

    await harness.gateway.refreshSessions();
    await expect(client.nextType("job_cancel", 150)).rejects.toThrow(/timed out/);
    await expect(client.nextType("job", 150)).rejects.toThrow(/timed out/);
  });

  it("keeps serving the current job when a refresh payload is invalid", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const epoch = makeEpoch({ startsAt: clock.value - 1_000, endsAt: clock.value + 3_600_000 });
    const first = makeJob({ issuedAt: clock.value - 1_000, deadline: clock.value + 60_000 });
    const source = new MutableJobSource(makeSnapshot(first, { epoch }));
    const harness = await startHarness({
      jobSource: source,
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);

    source.snapshot = makeSnapshot(first, { epoch, shiftLimit: 500 });
    await harness.gateway.refreshSessions();
    const shiftError = await client.nextType("error");
    expect(shiftError.payload).toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });

    source.snapshot = makeSnapshot(first, { epoch, epochMiningSeed: new Uint8Array(31) });
    await harness.gateway.refreshSessions();
    const seedError = await client.nextType("error");
    expect(seedError.payload).toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });

    client.send("share", {
      shareId: uuidv7(),
      jobId: first.jobId,
      nonce: "6",
      solution: solution(25),
    });
    const accepted = await client.nextType("verdict");
    expect(accepted.payload).toMatchObject({ status: "accepted", stage: "pool", final: false });
  });

  it("cancels the served job when the pool drains", async () => {
    const identity = await createIdentity();
    const job = makeJob();
    const harness = await startHarness({
      jobSource: makeJobSource(job),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);

    const closed = client.closed;
    harness.gateway.closeAll();

    const cancel = await client.nextType("job_cancel");
    expect(cancel.payload).toMatchObject({ jobId: job.jobId, reason: "draining" });
    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({
      code: "SERVER_DRAINING",
      retryable: true,
      retryAfterMs: 5_000,
    });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4009, reconnectAfterMs: 5_000 });
    expect(await closed).toMatchObject({ code: 4009 });
    expect(harness.gateway.stats().sessions).toBe(0);
  });

  it("uses a schema-valid heartbeat even when the option is out of range", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      heartbeat: { intervalMs: 1, timeoutMs: 1 },
      refreshIntervalMs: 0,
    });
    const { client, welcome } = await openReady(harness.port, identity.token);
    expect(welcome.payload).toMatchObject({
      heartbeat: { intervalMs: 5_000, timeoutMs: 10_000 },
    });
    await client.close();
  });
});

describeWithBun("GPP/1 capability negotiation", () => {
  it("grants each supported capability exactly once", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", {
      ...helloPayload(identity.token),
      capabilities: [
        "gpp/credit-1",
        "gpp/credit-1",
        "gpp/resume-1",
        "gpp/unknown-1",
        "gpp/resume-1",
      ],
    });

    const welcome = await client.nextType("welcome");
    expect((welcome.payload as { capabilities: string[] }).capabilities).toEqual([
      "gpp/credit-1",
      "gpp/resume-1",
    ]);
    await client.nextType("epoch");
    await client.nextType("job");
    await client.nextType("difficulty");
    await client.nextType("credit");
  });
});

describeWithBun("GPP/1 resume binding", () => {
  it("rejects a token presented by a different client", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const { client, welcome } = await openReady(harness.port, identity.token);
    const resumeToken = (welcome.payload as { resumeToken?: string }).resumeToken;
    if (!resumeToken) throw new Error("welcome did not include a resume token");
    await client.close();

    const resumed = await TestClient.connect(harness.port);
    const hello = helloPayload(identity.token);
    resumed.send("hello", {
      ...hello,
      client: { ...hello.client, platform: "windows" },
      resume: { token: resumeToken },
    });
    const error = await resumed.nextType("error");
    expect(error.payload).toMatchObject({ code: "RESUME_UNKNOWN" });
    const close = await resumed.nextType("close");
    expect(close.payload).toMatchObject({ code: 4008 });
  });
});

describeWithBun("GPP/1 share queue admission and scorer faults", () => {
  it("accepts a burst of shares without rate limiting or blocking enqueue", async () => {
    const identity = await createIdentity();
    const scorer = new GatedScorer();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer,
      maxInflightShares: 1,
      refreshIntervalMs: 0,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    const count = 20;
    for (let index = 0; index < count; index += 1) {
      client.send("share", {
        shareId: uuidv7(),
        jobId,
        nonce: String(100 + index),
        solution: solution(60 + index),
      });
    }

    // The queue accepted every share while the scorer is still gated: no
    // BACKPRESSURE, RATE_LIMITED, or SCORER_UNAVAILABLE response.
    await expect(client.nextType("error", 250)).rejects.toThrow(/timed out/);
    expect(harness.gateway.stats()).toMatchObject({
      sharesReceived: count,
      pendingShares: 0,
      backpressureEvents: 0,
    });

    scorer.release.resolve();
    const verdicts = new Set<string>();
    for (let index = 0; index < count; index += 1) {
      const verdict = await client.nextType("verdict");
      const payload = verdict.payload;
      if (
        typeof payload !== "object" ||
        payload === null ||
        !("shareId" in payload) ||
        typeof payload.shareId !== "string"
      ) {
        throw new Error("verdict payload is missing a shareId");
      }
      verdicts.add(payload.shareId);
    }
    expect(verdicts.size).toBe(count);
    expect(scorer.calls).toBe(count);
  });

  it("turns a malformed scorer result into a recorded SHARE_INVALID rejection", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new MalformedScorer(),
      refreshIntervalMs: 0,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "9", solution: solution(28) });

    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "rejected",
      stage: "pool",
      final: true,
      reasonCode: "SHARE_INVALID",
    });
    const stored = await miningStore.findShareByClientId(identity.userId, shareId);
    expect(stored?.verdicts[0]?.reasonCode).toBe("SHARE_INVALID");
  });
});

describeWithBun("GPP/1 handshake races", () => {
  it("rejects a pipelined second hello", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", helloPayload(identity.token));
    client.send("hello", helloPayload(identity.token));

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "PROTOCOL_VIOLATION" });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4004 });
  });

  it("rejects data frames that arrive while the hello is authenticating", async () => {
    const awaiting = Promise.withResolvers<RigIdentity | null>();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      authenticate: async () => awaiting.promise,
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", helloPayload("gpr_pending_authentication"));
    client.send("ping", { nonce: 1 });

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "PROTOCOL_VIOLATION" });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4004 });

    awaiting.resolve(null);
  });
});

describeWithBun("GPP/1 handshake admission", () => {
  it("requires auth before rejecting an unsupported version", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.sendRaw(
      client.rawEnvelope("hello", {
        protocolVersion: "2.0.0",
        client: { name: "glyph-tui", version: "0.1.0", platform: "linux" },
        capabilities: [],
      }),
    );

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "AUTH_REQUIRED", retryable: false });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4000 });
  });

  it("treats a slow credential lookup after hello as an internal delay, not missing auth", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      authenticate: () => new Promise<null>(() => {}),
      handshakeTimeoutMs: 1_000,
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", helloPayload("gpr_slow_authentication"));

    const error = await client.nextType("error", 2_000);
    expect(error.payload).toMatchObject({ code: "INTERNAL", retryable: true });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 1013 });
  });

  it("rejects an over-budget IP before the upgrade allocates state", async () => {
    let calls = 0;
    const admission: HandshakeAdmission = {
      async consume(_scope, _key) {
        calls += 1;
        return calls === 1
          ? { allowed: true, retryAfterMs: 0 }
          : { allowed: false, retryAfterMs: 30_000 };
      },
    };
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      admission,
      refreshIntervalMs: 0,
    });
    const url = `http://127.0.0.1:${harness.port}/gpp/v1`;
    const first = await fetch(url, { headers: { "cf-connecting-ip": "203.0.113.7" } });
    expect(first.status).toBe(400);
    const second = await fetch(url, { headers: { "cf-connecting-ip": "203.0.113.7" } });
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("30");
    expect(calls).toBe(2);
  });

  it("fails closed with 503 when admission storage is unavailable", async () => {
    const admission: HandshakeAdmission = {
      async consume() {
        return { allowed: false, retryAfterMs: 1_000, unavailable: true };
      },
    };
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      admission,
      refreshIntervalMs: 0,
    });
    const response = await fetch(`http://127.0.0.1:${harness.port}/gpp/v1`);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
  });

  it("fails closed when the admission limiter throws", async () => {
    const admission: HandshakeAdmission = {
      async consume() {
        throw new Error("limiter crashed");
      },
    };
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      admission,
      refreshIntervalMs: 0,
    });
    const response = await fetch(`http://127.0.0.1:${harness.port}/gpp/v1`);
    expect(response.status).toBe(503);
  });

  it("closes a per-user over-budget handshake with SERVER_OVERLOADED", async () => {
    const admission: HandshakeAdmission = {
      async consume(scope) {
        return scope === "ip"
          ? { allowed: true, retryAfterMs: 0 }
          : { allowed: false, retryAfterMs: 30_000 };
      },
    };
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      admission,
      authenticate: async () => ({ rigId: "rig-1", userId: "user-1" }),
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", helloPayload("gpp_any_token"));

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "SERVER_OVERLOADED", retryable: true });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4011 });
    expect(await client.closed).toMatchObject({ code: 4011 });
    expect(harness.gateway.stats().sessions).toBe(0);
  });
});

describeWithBun("GPP/1 banned accounts", () => {
  it("rejects a forbidden rig owner with AUTH_FORBIDDEN and 4001", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      authenticate: async () => ({ rigId: "rig-banned", userId: "user-banned", forbidden: true }),
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", helloPayload("gpp_any_token"));

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "AUTH_FORBIDDEN", retryable: false });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4001 });
    expect(await client.closed).toMatchObject({ code: 4001 });
    expect(harness.gateway.stats().sessions).toBe(0);
  });

  it("rejects a banned owner's still-valid rig token with AUTH_FORBIDDEN", async () => {
    const identity = await createIdentity();
    await db.update(user).set({ banned: true }).where(eq(user.id, identity.userId));
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", helloPayload(identity.token));

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "AUTH_FORBIDDEN", retryable: false });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4001 });
    expect(await client.closed).toMatchObject({ code: 4001 });
  });

  it("closes a live session when the account is banned", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);

    expect(harness.gateway.closeUser("another-user")).toBe(0);
    expect(harness.gateway.closeUser(identity.userId)).toBe(1);

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "AUTH_FORBIDDEN" });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4001 });
    expect(await client.closed).toMatchObject({ code: 4001 });
    expect(harness.gateway.stats().sessions).toBe(0);
  });
});

describeWithBun("GPP/1 live rig invalidation", () => {
  it("closes only the invalidated rig session with AUTH_INVALID", async () => {
    const revoked = await createIdentity();
    const healthy = await createIdentity();
    const harness = await startHarness({
      // No provider work: the test only needs two ready sessions.
      jobSource: {
        async snapshotFor() {
          return { epoch: null, job: null, difficulty: null };
        },
      },
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const first = await TestClient.connect(harness.port);
    first.send("hello", helloPayload(revoked.token));
    await first.nextType("welcome");
    const second = await TestClient.connect(harness.port);
    second.send("hello", helloPayload(healthy.token));
    await second.nextType("welcome");

    expect(harness.gateway.closeRig("another-rig")).toBe(0);
    expect(harness.gateway.closeRig(revoked.rigId)).toBe(1);

    const error = await first.nextType("error");
    expect(error.payload).toMatchObject({ code: "AUTH_INVALID" });
    const close = await first.nextType("close");
    expect(close.payload).toMatchObject({ code: 4001 });
    expect(await first.closed).toMatchObject({ code: 4001 });

    second.send("ping", { nonce: 7 });
    const pong = await second.nextType("pong");
    expect(pong.payload).toMatchObject({ nonce: 7 });
    expect(harness.gateway.stats().sessions).toBe(1);
  });
});

describeWithBun("GPP/1 session budgets", () => {
  it("answers only an admitted ping and recovers on the next window", async () => {
    const identity = await createIdentity();
    const clock = { value: Date.now() };
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      now: () => clock.value,
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    client.send("hello", helloPayload(identity.token, []));
    await client.nextType("welcome");
    await client.nextType("epoch");
    await client.nextType("job");
    await client.nextType("difficulty");

    client.send("ping", { nonce: 1 });
    expect(await client.nextType("pong")).toMatchObject({
      payload: { nonce: 1 },
    });

    client.send("ping", { nonce: 2 });
    const limited = await client.nextType("error");
    expect(limited.payload).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    await expect(client.nextType("pong", 250)).rejects.toThrow(/timed out/);

    clock.value += 1_001;
    client.send("ping", { nonce: 3 });
    expect(await client.nextType("pong")).toMatchObject({
      payload: { nonce: 3 },
    });
  });

  it("rate-limits hashrate telemetry to one per second", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token, ["gpp/hashrate-1"]);
    const hashrate = {
      sampledAt: Date.now(),
      windowMs: 1_000,
      hashesPerSecond: "1000",
    };
    client.send("hashrate", hashrate);
    client.send("hashrate", hashrate);

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
      retryAfterMs: expect.any(Number),
    });
  });

  it("counts malformed frames and closes the third with 4004", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const client = await TestClient.connect(harness.port);
    const malformed = new Uint8Array([0xc1]);
    client.sendRaw(malformed);
    expect((await client.nextType("error")).payload).toMatchObject({
      code: "PROTOCOL_VIOLATION",
    });
    client.sendRaw(malformed);
    expect((await client.nextType("error")).payload).toMatchObject({
      code: "PROTOCOL_VIOLATION",
    });
    client.sendRaw(malformed);
    expect((await client.nextType("error")).payload).toMatchObject({
      code: "PROTOCOL_VIOLATION",
    });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4004 });
    expect(await client.closed).toMatchObject({ code: 4004 });
  });

  it("caps unknown message types and then closes with 4004", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      sessionBudgets: { unknownTypesPerMinute: 2 },
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);
    client.sendRaw(client.rawEnvelope("mystery", {}));
    expect((await client.nextType("error")).payload).toMatchObject({ code: "UNKNOWN_TYPE" });
    client.sendRaw(client.rawEnvelope("mystery", {}));
    expect((await client.nextType("error")).payload).toMatchObject({ code: "UNKNOWN_TYPE" });
    client.sendRaw(client.rawEnvelope("mystery", {}));
    expect((await client.nextType("error")).payload).toMatchObject({
      code: "PROTOCOL_VIOLATION",
    });
    const close = await client.nextType("close");
    expect(close.payload).toMatchObject({ code: 4004 });
  });
});

describeWithBun("GPP/1 provider-final verdicts", () => {
  it("pushes a durable provider verdict once and polls it out of band", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const { client, jobId } = await openReady(harness.port, identity.token);
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "1", solution: solution(40) });
    await client.nextType("verdict");
    await client.nextType("credit");

    const stored = await miningStore.findShareByClientId(identity.userId, shareId);
    if (!stored) throw new Error("share was not recorded");
    await db.insert(verdicts).values({
      id: uuidv7(),
      shareId: stored.id,
      stage: "provider",
      status: "accepted",
      final: true,
      score: DEFAULT_SCORE.toString(),
      shift: 0,
      credit: "123",
      providerStatus: "accepted",
      providerReference: "provider-ref-1",
      duplicate: false,
      revision: 1,
    });
    await db
      .update(shares)
      .set({ status: "accepted", final: true })
      .where(eq(shares.id, stored.id));

    await harness.gateway.refreshSessions();
    const final = await client.nextType("verdict");
    expect(final.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "provider",
      final: true,
      duplicate: false,
      score: DEFAULT_SCORE.toString(),
      shift: 0,
      credit: "123",
      provider: { status: "accepted", reference: "provider-ref-1" },
    });

    await harness.gateway.refreshSessions();
    await expect(client.nextType("verdict", 250)).rejects.toThrow(/timed out/);
  });

  it("catches a final that lands while the miner is offline beyond replay", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const { client, welcome, jobId } = await openReady(harness.port, identity.token);
    const welcomePayload = welcome.payload;
    const resumeToken =
      "resumeToken" in welcomePayload && typeof welcomePayload.resumeToken === "string"
        ? welcomePayload.resumeToken
        : undefined;
    if (!resumeToken) throw new Error("welcome did not include a resume token");

    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "1", solution: solution(41) });
    await client.nextType("verdict");
    await client.nextType("credit");

    const stored = await miningStore.findShareByClientId(identity.userId, shareId);
    if (!stored) throw new Error("share was not recorded");
    // Outside the five-minute resume replay window, so only the durable
    // verdict cursor can deliver the final.
    await db
      .update(shares)
      .set({
        status: "accepted",
        final: true,
        receivedAt: new Date(Date.now() - 10 * 60_000),
      })
      .where(eq(shares.id, stored.id));
    await db.insert(verdicts).values({
      id: uuidv7(),
      shareId: stored.id,
      stage: "provider",
      status: "accepted",
      final: true,
      score: DEFAULT_SCORE.toString(),
      shift: 0,
      credit: "123",
      providerStatus: "accepted",
      providerReference: "provider-ref-2",
      duplicate: false,
      revision: 1,
    });
    await client.close();

    const resumed = await TestClient.connect(harness.port);
    resumed.send("hello", {
      ...helloPayload(identity.token),
      resume: { token: resumeToken },
    });
    await resumed.nextType("welcome");
    const final = await resumed.nextType("verdict");
    expect(final.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "provider",
      final: true,
      duplicate: false,
      credit: "123",
    });
  });
});

describeWithBun("GPP/1 lane telemetry", () => {
  async function waitForTelemetry(
    rigId: string,
    predicate: (rows: (typeof rigTelemetry.$inferSelect)[]) => boolean,
    timeoutMs = 3_000,
  ) {
    const deadline = Date.now() + timeoutMs;
    let rows: (typeof rigTelemetry.$inferSelect)[] = [];
    while (Date.now() < deadline) {
      rows = await db.select().from(rigTelemetry).where(eq(rigTelemetry.rigId, rigId));
      if (predicate(rows)) return rows;
      await Bun.sleep(20);
    }
    throw new Error(`telemetry did not reach the expected state; rows=${JSON.stringify(rows)}`);
  }

  function hashrate(tag: number, jobId?: string) {
    return {
      sampledAt: Date.now(),
      windowMs: 1_000,
      hashesPerSecond: "100.0",
      devices: [{ id: `gpu-${tag}`, hashesPerSecond: "100.0" }],
      ...(jobId === undefined ? {} : { jobId }),
    };
  }

  it("writes one row per lane and never lets one lane overwrite another", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      telemetryFlushMs: 20,
    });

    const lane0 = await openReady(harness.port, identity.token, ["gpp/hashrate-1"], 0);
    const lane1 = await openReady(harness.port, identity.token, ["gpp/hashrate-1"], 1);
    lane0.client.send("hashrate", hashrate(0, "job-a"));
    lane1.client.send("hashrate", hashrate(1, "job-b"));

    const rows = await waitForTelemetry(identity.rigId, (current) => current.length === 2);
    const byLane = new Map(rows.map((row) => [row.lane, row]));
    expect(byLane.get(0)?.hashesPerSecond).toBe("100.0");
    expect(byLane.get(0)?.jobId).toBe("job-a");
    expect(byLane.get(1)?.hashesPerSecond).toBe("100.0");
    expect(byLane.get(1)?.jobId).toBe("job-b");
    expect(byLane.get(0)?.sessionId).toBe(
      (lane0.welcome.payload as { sessionId: string }).sessionId,
    );
    expect(byLane.get(1)?.sessionId).toBe(
      (lane1.welcome.payload as { sessionId: string }).sessionId,
    );

    await lane0.client.close();
    await lane1.client.close();
  });

  it("keeps devices across a lane reconnect", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      telemetryFlushMs: 20,
    });

    const first = await openReady(harness.port, identity.token, ["gpp/hashrate-1"], 0);
    first.client.send("hashrate", {
      ...hashrate(0, "job-a"),
      devices: [
        { id: "gpu-0", hashesPerSecond: "100.0" },
        { id: "gpu-1", hashesPerSecond: "50.0" },
      ],
    });
    await waitForTelemetry(identity.rigId, (rows) => rows[0]?.devices.includes("gpu-1") === true);
    await first.client.close();

    const second = await openReady(harness.port, identity.token, ["gpp/hashrate-1"], 0);
    second.client.send("hashrate", hashrate(0, "job-a"));
    const rows = await waitForTelemetry(
      identity.rigId,
      (current) =>
        current.length === 1 &&
        current[0]?.sessionId === (second.welcome.payload as { sessionId: string }).sessionId &&
        current[0].devices.includes("gpu-1"),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.lane).toBe(0);
    await second.client.close();
  });

  it("coalesces frames across a job boundary without doubling the lane rate", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      telemetryFlushMs: 50,
      sessionBudgets: { hashratePerSecond: 10 },
    });
    const { client } = await openReady(harness.port, identity.token, ["gpp/hashrate-1"], 0);

    client.send("hashrate", hashrate(0, "job-a"));
    client.send("hashrate", hashrate(0, "job-b"));

    const rows = await waitForTelemetry(identity.rigId, (current) => current[0]?.jobId === "job-b");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hashesPerSecond).toBe("100.0");
    await client.close();
  });

  it("stores fourteen lanes for one rig", async () => {
    const identity = await createIdentity();
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
      telemetryFlushMs: 20,
    });

    const opened = [];
    for (let lane = 0; lane < 14; lane += 1) {
      const session = await openReady(harness.port, identity.token, ["gpp/hashrate-1"], lane);
      session.client.send("hashrate", hashrate(lane, "job-a"));
      opened.push(session);
    }

    const rows = await waitForTelemetry(identity.rigId, (current) => current.length === 14);
    expect(rows.map((row) => row.lane).sort((left, right) => left - right)).toEqual(
      Array.from({ length: 14 }, (_, index) => index),
    );
    const total = rows.reduce((sum, row) => sum + Number(row.hashesPerSecond), 0);
    expect(total).toBe(1_400);

    for (const session of opened) await session.client.close();
  });
});

describeWithBun("GPP/1 old-job grace", () => {
  it("accepts old-job shares through grace and reports stale after it lapses", async () => {
    const identity = await createIdentity();
    const oldJob = makeJob();
    const newJob = makeJob();
    const jobSource = new MutableJobSource(makeSnapshot(oldJob));
    const harness = await startHarness({
      jobSource,
      scorer: new CountingScorer(),
      refreshIntervalMs: 0,
    });
    const { client } = await openReady(harness.port, identity.token);

    await db
      .update(jobs)
      .set({ supersededAt: new Date(), graceUntil: new Date(Date.now() + 10_000) })
      .where(eq(jobs.id, oldJob.jobId));

    jobSource.snapshot = makeSnapshot(newJob);
    await harness.gateway.refreshSessions();
    await client.nextType("job");

    client.send("share", {
      shareId: uuidv7(),
      jobId: oldJob.jobId,
      nonce: "1",
      solution: solution(50),
    });
    expect((await client.nextType("verdict")).payload).toMatchObject({
      status: "accepted",
      final: false,
    });

    await db
      .update(jobs)
      .set({ graceUntil: new Date(Date.now() - 1_000) })
      .where(eq(jobs.id, oldJob.jobId));
    client.send("share", {
      shareId: uuidv7(),
      jobId: oldJob.jobId,
      nonce: "2",
      solution: solution(51),
    });
    expect((await client.nextType("verdict")).payload).toMatchObject({
      status: "stale",
      final: true,
      reasonCode: "JOB_STALE",
    });

    const row = await db.select().from(jobs).where(eq(jobs.id, oldJob.jobId));
    expect(row[0]?.cancelledAt).not.toBeNull();
    expect(row[0]?.cancelReason).toBe("replaced");
    await client.close();
  });
});
