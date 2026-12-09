import type { Server } from "bun";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../db/client.ts";
import { user } from "../db/schema.ts";
import {
  decodeMessage,
  type Envelope,
  encodeMessage,
  encodeMessagePack,
  type MessageType,
  type PayloadByType,
  POOL_CAPABILITIES,
  ulid,
} from "../protocol/index.ts";
import { createRig } from "../rigs/index.ts";
import {
  createMiningGateway,
  type GppSocketData,
  isMiningPath,
  type MiningGatewayOptions,
} from "./gateway.ts";
import { sha256 } from "./hash.ts";
import { jobs, shares } from "./schema.ts";
import { miningStore } from "./store.ts";
import {
  type JobSource,
  type MiningJob,
  ScorerUnavailableError,
  type ShareScorer,
  type ShareScoringInput,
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
const userIds: string[] = [];

async function startHarness(options: MiningGatewayOptions) {
  const gateway = createMiningGateway(options);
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
  return { userId, rigId: issued.rig.id, token: issued.token };
}

function helloPayload(token: string, capabilities: string[] = [...POOL_CAPABILITIES]) {
  return {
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
) {
  const client = await TestClient.connect(port);
  client.send("hello", helloPayload(token, capabilities));
  const welcome = await client.nextType("welcome");
  const epoch = await client.nextType("epoch");
  const job = await client.nextType("job");
  await client.nextType("difficulty");
  if (capabilities.includes("gpp/credit-1")) await client.nextType("credit");
  const jobId = (job.payload as { jobId: string }).jobId;
  return { client, welcome, epoch, job, jobId };
}

afterEach(async () => {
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
  for (const userId of userIds.splice(0)) {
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
    await expect(client.closed).resolves.toMatchObject({ code: 4001 });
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
    await expect(client.nextType("pong")).resolves.toMatchObject({ type: "pong" });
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
    await expect(client.nextType("pong")).resolves.toMatchObject({ type: "pong" });
  });

  it("closes on a text frame with 1003", async () => {
    const harness = await startHarness({
      jobSource: makeJobSource(makeJob()),
      scorer: new CountingScorer(),
    });
    const client = await TestClient.connect(harness.port);
    client.ws.send("not a binary frame");
    await expect(client.closed).resolves.toMatchObject({ code: 1003 });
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

  it("rejects an out-of-range nonce without recording a share", async () => {
    const { client, jobId } = await readyWithJob();
    const shareSolution = solution(6);
    client.send("share", {
      shareId: uuidv7(),
      jobId,
      nonce: "999",
      solution: shareSolution,
    });
    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "NONCE_OUT_OF_RANGE" });
    await expect(miningStore.findShareBySolution(jobId, sha256(shareSolution))).resolves.toBeNull();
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

  it("rejects a child that does not beat its parent on the same task data", async () => {
    const { client, jobId } = await readyWithJob(4_000n, makeJob(), 0, { score: 4_000n, shift: 0 });
    const shareId = uuidv7();
    client.send("share", { shareId, jobId, nonce: "11", solution: solution(9) });

    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "rejected",
      stage: "pool",
      reasonCode: "PARENT_NOT_BEATEN",
      shift: 0,
    });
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
    await expect(miningStore.findShareByClientId(identity.userId, shareId)).resolves.toBeNull();
  });

  it("returns a stale verdict for an expired job", async () => {
    const now = Date.now();
    const expired = makeJob({
      issuedAt: now - 120_000,
      deadline: now - 60_000,
    });
    const { client, jobId } = await readyWithJob(DEFAULT_SCORE, expired);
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
    client.send("share", { shareId: uuidv7(), jobId, nonce: "6", solution: solution(11) });

    const error = await client.nextType("error");
    expect(error.payload).toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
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
});
