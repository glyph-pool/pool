import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { uuidv7 } from "uuidv7";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { parseEnv } from "../../src/config.ts";
import { closeDatabase, db } from "../../src/db/client.ts";
import { user } from "../../src/db/schema.ts";
import { registerMiningRoutes, type TaskArtifactStore } from "../../src/mining/artifacts.ts";
import { sha256Hex } from "../../src/mining/hash.ts";
import {
  createMemoryShareQueue,
  createMiningGateway,
  createShareQueueWorker,
  type GppSocketData,
  type JobSource,
  type MiningJob,
  miningStore,
  type ShareQueueWorker,
  type ShareScorer,
  type ShareScoringInput,
} from "../../src/mining/index.ts";
import { jobs, shares } from "../../src/mining/schema.ts";
import {
  DEFAULT_SHARE_DEADLINE_GRACE_MS,
  decodeMessage,
  type Envelope,
  encodeMessage,
  type MessageType,
  type PayloadByType,
  ulid,
} from "../../src/protocol/index.ts";
import { createRig } from "../../src/rigs/index.ts";
import { createMiningRuntime, resolveMiningRuntimeConfig } from "../../src/runtime/mining.ts";
import { createServerFetch } from "../../src/runtime/server.ts";
import { getMiningRuntimeStatus, resetMiningRuntimeStatus } from "../../src/runtime/status.ts";

const describeWithBun = typeof Bun === "undefined" ? describe.skip : describe;
const CLIENT_TIMEOUT_MS = 3_000;

class MemoryArtifactStore implements TaskArtifactStore {
  readonly entries = new Map<string, Uint8Array>();

  async put(content: Uint8Array): Promise<{ sha256: string; sizeBytes: number }> {
    const sha256 = sha256Hex(content);
    this.entries.set(sha256, content);
    return { sha256, sizeBytes: content.byteLength };
  }

  async get(
    sha256: string,
  ): Promise<{ sha256: string; sizeBytes: number; content: Uint8Array } | null> {
    const content = this.entries.get(sha256);
    return content ? { sha256, sizeBytes: content.byteLength, content } : null;
  }
}

function makeJob(): MiningJob {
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
      artifactUrl: "https://pool.test/v1/tasks/abc",
      artifactSha256: new Uint8Array(32).fill(4),
      sizeBytes: 1_024,
    },
    thresholds: { pool: 4_350n, network: 1_000_000n },
    nonce: { min: 0n, max: 255n },
    algorithm: { id: "bpp9000", version: "1.0.0" },
  };
}

function makeJobSource(job: MiningJob): JobSource {
  const now = Date.now();
  return {
    async snapshotFor() {
      return {
        epoch: { epoch: 243, phase: "mining", startsAt: now - 1_000, endsAt: now + 3_600_000 },
        job,
        difficulty: { pool: 4_350n, network: 1_000_000n, effectiveFrom: now - 1_000 },
        epochMiningSeed: new Uint8Array(32).fill(0x5c),
        shiftLimit: 6,
      };
    },
  };
}

class StubScorer implements ShareScorer {
  calls = 0;

  async scoreShare(_input: ShareScoringInput) {
    this.calls += 1;
    return { score: 4_350n, shift: 0, parent: { score: 5_000n, shift: 0 } };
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
  private readonly queue: Envelope[] = [];
  private readonly waiters: Waiter[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const envelope = decodeMessage(new Uint8Array(event.data)).envelope;
      const index = this.waiters.findIndex((waiter) => waiter.type === envelope.type);
      if (index === -1) {
        this.queue.push(envelope);
        return;
      }
      const [waiter] = this.waiters.splice(index, 1);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(envelope);
      }
    };
  }

  static async connect(port: number): Promise<TestClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/gpp/v1`);
    const client = new TestClient(ws);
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

  nextType(type: MessageType, timeoutMs = CLIENT_TIMEOUT_MS): Promise<Envelope> {
    const queuedIndex = this.queue.findIndex((envelope) => envelope.type === type);
    const queued = this.queue[queuedIndex];
    if (queued) {
      this.queue.splice(queuedIndex, 1);
      return Promise.resolve(queued);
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

  close(): void {
    this.ws.close();
  }
}

const servers: Bun.Server<GppSocketData>[] = [];
const clients: WebSocket[] = [];
const workers: ShareQueueWorker[] = [];
const userIds: string[] = [];

async function createIdentity(): Promise<{ userId: string; token: string }> {
  const userId = uuidv7();
  const suffix = userId.replaceAll("-", "").slice(0, 18);
  await db.insert(user).values({
    id: userId,
    name: `runtime-${suffix}`,
    email: `t_${suffix}@id.glyph-pool.invalid`,
    username: `t_${suffix}`,
  });
  const issued = await createRig(userId, "runtime-rig");
  userIds.push(userId);
  return { userId, token: issued.token };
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
  resetMiningRuntimeStatus();
  for (const userId of userIds.splice(0)) {
    await db.delete(shares).where(eq(shares.userId, userId));
    await db.delete(jobs).where(eq(jobs.userId, userId));
    await db.delete(user).where(eq(user.id, userId));
  }
});

afterAll(async () => {
  await closeDatabase();
});

describeWithBun("runtime HTTP and GPP wiring", () => {
  it("serves artifacts and HTTP through Hono while upgrading GPP sessions", async () => {
    const artifacts = new MemoryArtifactStore();
    const http = new Hono();
    registerMiningRoutes(http, artifacts);
    http.get("/healthz", (c) => c.json({ status: "ok" }));

    const job = makeJob();
    const scorer = new StubScorer();
    const queue = createMemoryShareQueue();
    const gateway = createMiningGateway({
      jobSource: makeJobSource(job),
      shareQueue: queue,
      allowedOrigins: ["https://pool.glyphq.org"],
    });
    const worker = createShareQueueWorker({
      queue,
      store: miningStore,
      scorer,
      sink: gateway,
      shareDeadlineGraceMs: DEFAULT_SHARE_DEADLINE_GRACE_MS,
      retryDelayMs: 0,
      log: () => {},
      logError: () => {},
    });
    worker.start();
    workers.push(worker);
    const server = Bun.serve({
      port: 0,
      fetch: createServerFetch((request) => http.fetch(request), gateway),
      websocket: gateway.websocket,
    });
    servers.push(server);
    const port = server.port ?? 0;

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);

    const stored = await artifacts.put(new TextEncoder().encode("task-bytes"));
    const artifact = await fetch(`http://127.0.0.1:${port}/v1/tasks/${stored.sha256}`);
    expect(artifact.status).toBe(200);
    expect(artifact.headers.get("X-Content-SHA256")).toBe(stored.sha256);
    expect(await artifact.text()).toBe("task-bytes");

    const head = await fetch(`http://127.0.0.1:${port}/v1/tasks/${stored.sha256}`, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe(String(stored.sizeBytes));

    const plain = await fetch(`http://127.0.0.1:${port}/gpp/v1`);
    expect(plain.status).toBe(426);
    expect(plain.headers.get("Upgrade")).toBe("websocket");

    const rejected = await fetch(`http://127.0.0.1:${port}/v1/ws`, {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        Origin: "https://evil.example",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    });
    expect(rejected.status).toBe(403);

    const identity = await createIdentity();
    const client = await TestClient.connect(port);
    clients.push(client.ws);
    client.send("hello", {
      protocolVersion: "1.0.0",
      client: {
        name: "runtime-test",
        version: "0.1.0",
        platform: "linux",
        arch: "x86_64",
      },
      capabilities: ["gpp/two-stage-verdict-1"],
      auth: { rigToken: identity.token },
    });

    const welcome = await client.nextType("welcome");
    expect(welcome.payload).toMatchObject({ rigId: expect.any(String), userId: identity.userId });
    await client.nextType("epoch");
    const jobEnvelope = await client.nextType("job");
    await client.nextType("difficulty");
    const jobPayload = jobEnvelope.payload as { jobId: string };
    expect(jobPayload.jobId).toBe(job.jobId);

    const shareId = uuidv7();
    client.send("share", {
      shareId,
      jobId: jobPayload.jobId,
      nonce: "1",
      solution: new Uint8Array(32).fill(2),
    });
    const verdict = await client.nextType("verdict");
    expect(verdict.payload).toMatchObject({
      shareId,
      status: "accepted",
      stage: "pool",
      final: false,
    });
    expect(scorer.calls).toBe(1);
    client.close();
  });
});

describe("mining runtime configuration", () => {
  const baseEnv = {
    NODE_ENV: "development",
    DATABASE_URL: "postgres://glyph:glyph@localhost:5432/glyph_pool",
    BETTER_AUTH_URL: "http://localhost:4000",
    WEB_ORIGIN: "http://localhost:3000",
    BETTER_AUTH_SECRET: "local-development-secret-0123456789",
  };

  it("degrades explicitly when the provider or scorer is not configured", () => {
    const parsed = parseEnv(baseEnv);
    const { missing } = resolveMiningRuntimeConfig(parsed);
    expect(missing).toEqual([
      "provider_not_configured",
      "scorer_not_configured",
      "public_api_base_url_not_configured",
    ]);

    const runtime = createMiningRuntime({
      env: parsed,
      dependencies: { artifactStore: new MemoryArtifactStore() },
    });
    expect(runtime.provider).toBeNull();
    runtime.start();
    expect(getMiningRuntimeStatus()).toMatchObject({
      mode: "degraded",
      provider: { configured: false, running: false },
      gateway: { mounted: true },
    });
    runtime.stop();
  });

  it("starts the provider submission worker and gates jobs on scorer readiness", async () => {
    const parsed = parseEnv({
      ...baseEnv,
      PROVIDER_BASE_URL: "https://provider.example",
      PROVIDER_API_TOKEN: "provider-token-value",
      PUBLIC_API_BASE_URL: "http://localhost:4000",
      SCORER_URL: "http://127.0.0.1:4100",
      SCORER_READY_CACHE_MS: "0",
    });
    let ready = false;
    const runtime = createMiningRuntime({
      env: parsed,
      dependencies: {
        artifactStore: new MemoryArtifactStore(),
        shareQueue: createMemoryShareQueue(),
        scorerClient: {
          ready: async () =>
            ready
              ? {
                  ready: true,
                  scorerVersion: "test",
                  backend: "test",
                  algorithms: ["bpp9000"],
                  workers: 1,
                }
              : { ready: false, reason: "warming" },
        },
      },
    });

    runtime.start();
    await runtime.provider?.submissionWorker.runOnce();
    expect(await runtime.scorerReady()).toBe(false);
    expect(getMiningRuntimeStatus()).toMatchObject({
      mode: "degraded",
      provider: { configured: true, running: true },
      scorer: { configured: true, ready: false },
    });

    ready = true;
    expect(await runtime.scorerReady()).toBe(true);
    expect(getMiningRuntimeStatus().scorer.ready).toBe(true);

    runtime.stop();
    expect(getMiningRuntimeStatus()).toMatchObject({
      mode: "stopped",
      provider: { running: false },
    });
  });
});
