import { afterEach, describe, expect, it } from "vitest";
import {
  type AntAnchorEvent,
  type AntPhase,
  createProviderClient,
  ProviderAuthError,
  parseSseStream,
  type RawSseEvent,
} from "../../src/provider/index.ts";
import { TOKEN } from "./fixtures.ts";
import {
  header,
  type MockHandler,
  type MockServer,
  requestAt,
  sendProblem,
  startMockServer,
  startSse,
} from "./mock-server.ts";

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

function anchorEvent(tick: number): AntAnchorEvent {
  return { epoch: 243, tick, digest: "cd".repeat(32) };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (instance) => await instance.close()));
});

describe("SSE parser", () => {
  it("parses IDs, event names, comments, retry and multi-line data across chunks", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      "id: 1\r\nevent: phase\r\n",
      'data: {"name":"mining"}\r\n\r\n: keepalive\n',
      "retry: 500\nid: 2\nevent: anchor\ndata: line1\ndata: line2\n\n",
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    const events: RawSseEvent[] = [];
    for await (const event of parseSseStream(stream)) {
      events.push(event);
    }

    expect(events).toEqual([
      { id: "1", event: "phase", data: '{"name":"mining"}', retry: null },
      { id: "2", event: "anchor", data: "line1\nline2", retry: 500 },
    ]);
  });
  it("emits a control event for a retry-only block", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("retry: 1500\n\n"));
        controller.close();
      },
    });
    const events: RawSseEvent[] = [];
    for await (const event of parseSseStream(stream)) {
      events.push(event);
    }

    expect(events).toEqual([{ id: null, event: null, data: "", retry: 1500 }]);
  });
});

describe("ant event stream", () => {
  it("dispatches phase and anchor handlers, reconnects with Last-Event-ID and aborts", async () => {
    let connections = 0;
    const mock = await server((request, response) => {
      if (request.path !== "/v1/ant/events") {
        sendProblem(response, 404, "not found");
        return;
      }
      connections += 1;
      startSse(response);
      if (connections === 1) {
        expect(header(request, "last-event-id")).toBeUndefined();
        response.write(`id: 1\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
        response.write(
          `id: 2\nevent: anchor\ndata: ${JSON.stringify(anchorEvent(93_225_924))}\n\n`,
        );
        response.end();
        return;
      }
      expect(header(request, "last-event-id")).toBe("2");
      response.write(`id: 3\nevent: anchor\ndata: ${JSON.stringify(anchorEvent(93_225_925))}\n\n`);
      // Keep the second connection open until the test aborts.
    });
    const provider = client(mock.baseUrl);
    const phases: AntPhase[] = [];
    const anchors: AntAnchorEvent[] = [];
    const controller = new AbortController();

    await provider.antEvents({
      signal: controller.signal,
      onPhase: (value) => {
        phases.push(value);
      },
      onAnchor: (value) => {
        anchors.push(value);
        if (anchors.length === 2) {
          controller.abort();
        }
      },
    });

    expect(connections).toBe(2);
    expect(phases).toEqual([phase]);
    expect(anchors.map((event) => event.tick)).toEqual([93_225_924, 93_225_925]);
    expect(header(requestAt(mock.requests, 0), "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(requestAt(mock.requests, 1), "last-event-id")).toBe("2");
  });

  it("sends the initial Last-Event-ID cursor", async () => {
    const mock = await server((request, response) => {
      expect(header(request, "last-event-id")).toBe("41");
      startSse(response);
      response.write(`id: 42\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
    });
    const provider = client(mock.baseUrl);
    const controller = new AbortController();

    await provider.antEvents({
      signal: controller.signal,
      lastEventId: "41",
      onPhase: () => controller.abort(),
    });

    expect(mock.requests).toHaveLength(1);
  });

  it("skips unknown events and reports them without applying them", async () => {
    const mock = await server((_request, response) => {
      startSse(response);
      response.write('id: 1\nevent: tick\ndata: {"tick":93225925}\n\n');
      response.write(`id: 2\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
    });
    const provider = client(mock.baseUrl);
    const controller = new AbortController();
    const unknown: { name: string; data: string }[] = [];

    await provider.antEvents({
      signal: controller.signal,
      onUnknownEvent: (name, data) => {
        unknown.push({ name, data });
      },
      onPhase: () => controller.abort(),
    });

    expect(unknown).toEqual([{ name: "tick", data: '{"tick":93225925}' }]);
  });

  it("applies a standalone retry field to the reconnect delay", async () => {
    let connections = 0;
    const mock = await server((_request, response) => {
      connections += 1;
      startSse(response);
      if (connections === 1) {
        response.write("retry: 4000\n\n");
        response.end();
        return;
      }
      response.write(`id: 2\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
    });
    const sleeps: number[] = [];
    const provider = createProviderClient({
      baseUrl: mock.baseUrl,
      token: TOKEN,
      sseRetryMs: 0,
      random: () => 0.5,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
      timeoutMs: 500,
    });
    const controller = new AbortController();

    await provider.antEvents({
      signal: controller.signal,
      onPhase: () => controller.abort(),
    });

    expect(connections).toBe(2);
    expect(sleeps).toEqual([2_000]);
  });

  it("resets the cursor and resyncs when the provider rejects it with 404", async () => {
    let connections = 0;
    const mock = await server((request, response) => {
      connections += 1;
      if (connections === 1) {
        expect(header(request, "last-event-id")).toBe("41");
        sendProblem(response, 404, "unknown cursor");
        return;
      }
      expect(header(request, "last-event-id")).toBeUndefined();
      startSse(response);
      response.write(`id: 1\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
    });
    const provider = client(mock.baseUrl);
    const controller = new AbortController();
    const resyncs: string[] = [];

    await provider.antEvents({
      signal: controller.signal,
      lastEventId: "41",
      onResync: (reason) => resyncs.push(reason),
      onPhase: () => controller.abort(),
    });

    expect(connections).toBe(2);
    expect(resyncs).toEqual(["Provider rejected the event cursor with HTTP 404"]);
  });

  it("resets the cursor and resyncs when the provider rejects it with 410", async () => {
    let connections = 0;
    const mock = await server((request, response) => {
      connections += 1;
      if (connections === 1) {
        expect(header(request, "last-event-id")).toBe("41");
        sendProblem(response, 410, "cursor is outside the replay window");
        return;
      }
      expect(header(request, "last-event-id")).toBeUndefined();
      startSse(response);
      response.write(`id: 1\nevent: phase\ndata: ${JSON.stringify(phase)}\n\n`);
    });
    const provider = client(mock.baseUrl);
    const controller = new AbortController();
    const resyncs: string[] = [];

    await provider.antEvents({
      signal: controller.signal,
      lastEventId: "41",
      onResync: (reason) => resyncs.push(reason),
      onPhase: () => controller.abort(),
    });

    expect(connections).toBe(2);
    expect(resyncs).toEqual(["Provider rejected the event cursor with HTTP 410"]);
  });

  it("stops on an authentication failure and redacts the token", async () => {
    const mock = await server((_request, response) => {
      sendProblem(response, 401, `invalid token ${TOKEN}`);
    });
    const provider = client(mock.baseUrl);

    const error = await provider.antEvents().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderAuthError);
    expect((error as ProviderAuthError).message).not.toContain(TOKEN);
    expect((error as ProviderAuthError).problem?.detail).toContain("[redacted]");
  });
});
