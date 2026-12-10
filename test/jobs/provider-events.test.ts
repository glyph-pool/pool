import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../src/db/client.ts";
import {
  createProviderEventFeed,
  MemoryProviderEventCursorStore,
  PostgresProviderEventCursorStore,
  type ProviderEvent,
} from "../../src/jobs/provider-events.ts";
import { providerEventCursors } from "../../src/jobs/schema.ts";
import {
  type AntAnchorEvent,
  type AntPhase,
  createProviderClient,
} from "../../src/provider/index.ts";
import { TOKEN } from "../provider/fixtures.ts";
import {
  header,
  type MockHandler,
  type MockServer,
  requestAt,
  sendProblem,
  startMockServer,
  startSse,
} from "../provider/mock-server.ts";

const servers: MockServer[] = [];

async function server(handler: MockHandler): Promise<MockServer> {
  const instance = await startMockServer(handler);
  servers.push(instance);
  return instance;
}

function client(baseUrl: string) {
  return createProviderClient({
    baseUrl,
    token: TOKEN,
    maxAttempts: 1,
    sseRetryMs: 0,
    random: () => 0,
    sleep: async () => {},
    timeoutMs: 500,
  });
}

const phase: AntPhase = {
  name: "mining",
  epoch: 243,
  missing: [],
  seedsDisagree: false,
  prepare: "Mine from the freshest anchor.",
};

function anchor(tick: number): AntAnchorEvent {
  return { epoch: 243, tick, digest: "cd".repeat(32) };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (instance) => await instance.close()));
});

describe("PostgresProviderEventCursorStore", () => {
  it("round-trips and clears a cursor per feed", async () => {
    const feed = `test-${crypto.randomUUID()}`;
    const store = new PostgresProviderEventCursorStore({ database: db, feed });
    try {
      expect(await store.read()).toBeNull();
      await store.write("42");
      expect(await store.read()).toBe("42");
      await store.write(null);
      expect(await store.read()).toBeNull();
    } finally {
      await db.delete(providerEventCursors).where(eq(providerEventCursors.feed, feed));
    }
  });
});

describe("ProviderEventFeed", () => {
  it("persists the cursor after subscribers and reconnects with Last-Event-ID", async () => {
    let connections = 0;
    const mock = await server((request, response) => {
      connections += 1;
      startSse(response);
      if (connections === 1) {
        response.write(`id: 10\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
        response.write(`id: 11\nevent: anchor\ndata: ${JSON.stringify(anchor(93_225_924))}\n\n`);
        response.end();
        return;
      }
      expect(header(request, "last-event-id")).toBe("11");
      response.write(`id: 12\nevent: anchor\ndata: ${JSON.stringify(anchor(93_225_925))}\n\n`);
    });
    const store = new MemoryProviderEventCursorStore();
    const feed = createProviderEventFeed({
      client: client(mock.baseUrl),
      cursorStore: store,
      clock: () => 1_234_000,
    });
    const events: ProviderEvent[] = [];
    feed.subscribe((event) => {
      events.push(event);
    });

    await feed.start();
    // Real sockets: the event loop, not a fake clock, drives the stream.
    await vi.waitFor(() => expect(events.length).toBe(3));
    expect(await store.read()).toBe("12");
    expect(feed.status()).toMatchObject({
      state: "live",
      events: 3,
      reconnects: 1,
      lastEventAt: 1_234_000,
      lastErrorCode: null,
    });
    expect(header(requestAt(mock.requests, 0), "last-event-id")).toBeUndefined();
    expect(connections).toBe(2);
    await feed.stop();
  });

  it("clears the cursor and resyncs when the provider rejects it", async () => {
    let connections = 0;
    const mock = await server((request, response) => {
      connections += 1;
      if (connections === 1) {
        expect(header(request, "last-event-id")).toBe("41");
        sendProblem(response, 410, "cursor expired");
        return;
      }
      expect(header(request, "last-event-id")).toBeUndefined();
      startSse(response);
      response.write(`id: 50\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
    });
    const store = new MemoryProviderEventCursorStore("41");
    const feed = createProviderEventFeed({
      client: client(mock.baseUrl),
      cursorStore: store,
      clock: () => 1_234_000,
    });
    feed.subscribe((event) => {
      if (event.type === "phase") void feed.stop();
    });

    await feed.start();
    await vi.waitFor(() => expect(connections).toBe(2));
    await vi.waitFor(() => expect(feed.status().events).toBe(1));
    expect(feed.status().resyncs).toBe(1);
    expect(await store.read()).toBe("50");
  });

  it("keeps events flowing when cursor persistence fails", async () => {
    const mock = await server((_request, response) => {
      startSse(response);
      response.write(`id: 7\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
    });
    const feed = createProviderEventFeed({
      client: client(mock.baseUrl),
      cursorStore: {
        read: async () => null,
        write: async () => {
          throw new Error("database unavailable");
        },
      },
    });
    const events: ProviderEvent[] = [];
    feed.subscribe((event) => {
      events.push(event);
    });

    await feed.start();
    await vi.waitFor(() => expect(events.length).toBe(1));
    expect(feed.status().state).toBe("live");
    await feed.stop();
  });

  it("bounds the subscriber set", async () => {
    const feed = createProviderEventFeed({
      client: { antEvents: async () => {} },
      maxSubscribers: 1,
    });
    feed.subscribe(() => {});
    expect(() => feed.subscribe(() => {})).toThrow(/at most 1 listeners/);
  });

  it("degrades on a terminal auth failure instead of throwing", async () => {
    const mock = await server((_request, response) => {
      sendProblem(response, 401, "invalid token");
    });
    const feed = createProviderEventFeed({
      client: client(mock.baseUrl),
      cursorStore: new MemoryProviderEventCursorStore(),
    });

    await feed.start();
    await vi.waitFor(() => expect(feed.running).toBe(false));
    expect(feed.status()).toMatchObject({
      state: "degraded",
      lastErrorCode: "auth",
    });
  });
});
