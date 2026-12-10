import type { Server } from "bun";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.ts";
import { closeDatabase, db } from "../../src/db/client.ts";
import { user } from "../../src/db/schema.ts";
import {
  createMiningGateway,
  type GppSocketData,
  type MiningGateway,
} from "../../src/mining/gateway.ts";
import {
  decodeMessage,
  type Envelope,
  encodeMessage,
  type MessageType,
  type PayloadByType,
  ulid,
} from "../../src/protocol/index.ts";
import { createRig } from "../../src/rigs/index.ts";
import {
  BASE_URL,
  cleanupUsers,
  cookieHeader,
  createUserWithSession,
  signIn,
} from "../rigs/support.ts";

const describeWithBun = typeof Bun === "undefined" ? describe.skip : describe;

const CLIENT_TIMEOUT_MS = 3_000;

function helloPayload(token: string) {
  return {
    protocolVersion: "1.0.0",
    client: {
      name: "glyph-tui",
      version: "0.1.0",
      platform: "linux" as const,
      arch: "x86_64" as const,
    },
    capabilities: [] as string[],
    auth: { rigToken: token },
  };
}

class TestClient {
  readonly ws: WebSocket;
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly queue: Envelope[] = [];
  private readonly waiters: Array<{
    type: MessageType;
    resolve: (envelope: Envelope) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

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
}

const clients: WebSocket[] = [];
const servers: Server<GppSocketData>[] = [];

async function startHarness(): Promise<{ gateway: MiningGateway; port: number }> {
  const gateway = createMiningGateway({
    // A ready session with no provider work is enough to exercise auth
    // invalidation; nothing in these tests depends on jobs or shares.
    jobSource: {
      async snapshotFor() {
        return { epoch: null, job: null, difficulty: null };
      },
    },
    refreshIntervalMs: 0,
  });
  const server = Bun.serve({
    port: 0,
    fetch(request, bunServer) {
      return gateway.handleUpgrade(request, bunServer);
    },
    websocket: gateway.websocket,
  });
  servers.push(server);
  return { gateway, port: server.port ?? 0 };
}

async function openSession(port: number, token: string): Promise<TestClient> {
  const client = await TestClient.connect(port);
  client.send("hello", helloPayload(token));
  await client.nextType("welcome");
  return client;
}

async function expectClosedWith(
  client: TestClient,
  code: string,
  closeCode: number,
): Promise<void> {
  const error = await client.nextType("error");
  expect(error.payload).toMatchObject({ code });
  const close = await client.nextType("close");
  expect(close.payload).toMatchObject({ code: closeCode });
  await expect(client.closed).resolves.toMatchObject({ code: closeCode });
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
  await cleanupUsers();
});

afterAll(async () => {
  await closeDatabase();
});

describeWithBun("GPP/1 live session invalidation from the HTTP surface", () => {
  it("closes a live session when its rig is revoked", async () => {
    const session = await createUserWithSession();
    const issued = await createRig(session.userId, "revoked-rig");
    const harness = await startHarness();
    const client = await openSession(harness.port, issued.token);

    const response = await app.request(`${BASE_URL}/v1/rigs/${issued.rig.id}`, {
      method: "DELETE",
      headers: { Cookie: session.cookie },
    });
    expect(response.status).toBe(204);

    await expectClosedWith(client, "AUTH_INVALID", 4001);
    expect(harness.gateway.stats().sessions).toBe(0);
  });

  it("closes a live session when its rig credential is rotated", async () => {
    const session = await createUserWithSession();
    const issued = await createRig(session.userId, "rotated-rig");
    const harness = await startHarness();
    const client = await openSession(harness.port, issued.token);

    const response = await app.request(`${BASE_URL}/v1/rigs/${issued.rig.id}/rotate`, {
      method: "POST",
      headers: { Cookie: session.cookie },
    });
    expect(response.status).toBe(200);
    const rotated = (await response.json()) as { token: string };
    expect(rotated.token).not.toBe(issued.token);

    await expectClosedWith(client, "AUTH_INVALID", 4001);
    expect(harness.gateway.stats().sessions).toBe(0);
  });

  it("closes a live session when the account is banned by an admin", async () => {
    const target = await createUserWithSession();
    const issued = await createRig(target.userId, "banned-rig");
    const harness = await startHarness();
    const client = await openSession(harness.port, issued.token);

    const admin = await createUserWithSession();
    await db.update(user).set({ role: "admin" }).where(eq(user.id, admin.userId));
    const adminSignIn = await signIn(admin.username);
    expect(adminSignIn.status).toBe(200);

    const response = await app.request(`${BASE_URL}/api/auth/admin/ban-user`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader(adminSignIn),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ userId: target.userId }),
    });
    expect(response.status).toBe(200);

    await expectClosedWith(client, "AUTH_FORBIDDEN", 4001);
    expect(harness.gateway.stats().sessions).toBe(0);
  });

  it("leaves a healthy session open when another rig is revoked", async () => {
    const session = await createUserWithSession();
    const liveRig = await createRig(session.userId, "live-rig");
    const otherRig = await createRig(session.userId, "other-rig");
    const harness = await startHarness();
    const client = await openSession(harness.port, liveRig.token);

    const response = await app.request(`${BASE_URL}/v1/rigs/${otherRig.rig.id}`, {
      method: "DELETE",
      headers: { Cookie: session.cookie },
    });
    expect(response.status).toBe(204);

    client.send("ping", { nonce: 1 });
    const pong = await client.nextType("pong");
    expect(pong.payload).toMatchObject({ nonce: 1 });
    expect(harness.gateway.stats().sessions).toBe(1);
  });
});
