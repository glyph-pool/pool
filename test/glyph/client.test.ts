import { describe, expect, it, vi } from "vitest";
import {
  createGlyphClient,
  GlyphCircuitOpenError,
  GlyphClient,
  GlyphConfigurationError,
  GlyphNotFoundError,
  GlyphProtocolError,
  GlyphRateLimitError,
  GlyphTimeoutError,
  GlyphTransportError,
  GlyphUnavailableError,
} from "../../src/glyph/index.ts";

const BASE_URL = "https://glyph.test";

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

function client(
  handler: (call: Call) => Promise<Response> | Response,
  options: Partial<Parameters<typeof createGlyphClient>[0]> = {},
) {
  const calls: Call[] = [];
  const instance = createGlyphClient({
    baseUrl: BASE_URL,
    fetch: async (url, init) => {
      const call = { url, init };
      calls.push(call);
      return await handler(call);
    },
    sleep: async () => undefined,
    random: () => 0,
    ...options,
  });
  return { instance, calls };
}

function header(call: Call, name: string): string | null {
  return new Headers(call.init?.headers).get(name);
}

describe("glyph client configuration", () => {
  it("accepts a bare origin and rejects paths, credentials and non-http schemes", () => {
    expect(() => createGlyphClient({ baseUrl: `${BASE_URL}/` })).not.toThrow();
    expect(() => createGlyphClient({ baseUrl: `${BASE_URL}/v1` })).toThrow(GlyphConfigurationError);
    expect(() => createGlyphClient({ baseUrl: `${BASE_URL}?x=1` })).toThrow(
      GlyphConfigurationError,
    );
    expect(() => createGlyphClient({ baseUrl: "https://user:pass@glyph.test" })).toThrow(
      GlyphConfigurationError,
    );
    expect(() => createGlyphClient({ baseUrl: "ftp://glyph.test" })).toThrow(
      GlyphConfigurationError,
    );
  });

  it("exposes reads only; no request passthrough or write verb exists", () => {
    const methods = Object.getOwnPropertyNames(GlyphClient.prototype).filter(
      (name) => name !== "constructor",
    );
    expect(methods.sort()).toEqual([
      "clearCache",
      "getHealth",
      "getIdentity",
      "getStatus",
      "getTicks",
    ]);
    for (const name of methods) {
      expect(name).not.toMatch(/post|put|patch|delete|submit|request/i);
    }
  });
});

describe("glyph client reads", () => {
  it("fetches health with GET, a user agent and JSON accept", async () => {
    const { instance, calls } = client(() => jsonResponse({ status: "ok" }));

    await expect(instance.getHealth()).resolves.toMatchObject({
      data: { status: "ok" },
      stale: false,
      etag: null,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE_URL}/healthz`);
    expect(calls[0]?.init?.method).toBe("GET");
    expect(header(calls[0] as Call, "Accept")).toBe("application/json");
    expect(header(calls[0] as Call, "User-Agent")).toMatch(/^glyph-pool\//);
    expect(calls[0]?.init?.redirect).toBe("manual");
  });

  it("validates status fields and rejects malformed bodies", async () => {
    const { instance } = client(() => jsonResponse({ tick: "12" }));
    await expect(instance.getStatus()).rejects.toBeInstanceOf(GlyphProtocolError);

    const invalidJson = client(() => new Response("not json", { status: 200 }));
    await expect(invalidJson.instance.getStatus()).rejects.toBeInstanceOf(GlyphProtocolError);
  });

  it("encodes an identity path and refuses a non-identity value before fetching", async () => {
    const { instance, calls } = client(() => jsonResponse({ identity: "abc", label: "ABC" }));
    await expect(instance.getIdentity("abc")).resolves.toMatchObject({
      data: { identity: "abc", label: "ABC" },
    });
    expect(calls[0]?.url).toBe(`${BASE_URL}/v1/identities/abc`);

    await expect(instance.getIdentity("bad identity")).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(1);
  });
});

describe("glyph client caching", () => {
  it("serves a fresh cache entry without a second request", async () => {
    let now = 1_000;
    const { instance, calls } = client(() => jsonResponse({ tick: 10, epoch: 2 }), {
      now: () => now,
    });

    await instance.getStatus();
    now += 4_000;
    await expect(instance.getStatus()).resolves.toMatchObject({ data: { tick: 10 }, stale: false });
    expect(calls).toHaveLength(1);
  });

  it("serves stale data while one single-flight refresh runs", async () => {
    let now = 1_000;
    const { instance, calls } = client(() => jsonResponse({ tick: calls.length + 1 }), {
      now: () => now,
    });

    await instance.getStatus();
    now += 5_001;

    const first = await instance.getStatus();
    const second = await instance.getStatus();
    expect(first.stale).toBe(true);
    expect(second.stale).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(calls[1]?.url);
  });

  it("revalidates with If-None-Match and extends the entry on 304", async () => {
    let now = 1_000;
    const { instance, calls } = client(
      (call) => {
        if (header(call, "If-None-Match") === '"v1"') {
          return new Response(null, { status: 304 });
        }
        return jsonResponse({ tick: 7 }, { headers: { ETag: '"v1"' } });
      },
      { now: () => now },
    );

    const initial = await instance.getStatus();
    expect(initial.etag).toBe('"v1"');

    now += 1_000;
    const refreshed = await instance.getStatus({ forceRefresh: true });
    expect(calls).toHaveLength(2);
    expect(header(calls[1] as Call, "If-None-Match")).toBe('"v1"');
    expect(refreshed.stale).toBe(false);
    expect(refreshed.data).toEqual({ tick: 7 });
  });

  it("falls back to the last value when a refresh fails", async () => {
    let now = 1_000;
    let fail = false;
    const { instance } = client(
      () => {
        if (fail) {
          throw new TypeError("connection reset");
        }
        return jsonResponse({ tick: 9 });
      },
      { now: () => now, maxAttempts: 1 },
    );

    await instance.getStatus();
    now += 60_000;
    fail = true;

    await expect(instance.getStatus()).resolves.toMatchObject({
      data: { tick: 9 },
      stale: true,
    });
  });

  it("caches an identity 404 negatively for 60 seconds", async () => {
    let now = 1_000;
    let status = 404;
    const { instance, calls } = client(
      () => {
        if (status === 404) {
          return new Response(null, { status: 404 });
        }
        return jsonResponse({ identity: "abc" });
      },
      { now: () => now },
    );

    await expect(instance.getIdentity("abc")).rejects.toBeInstanceOf(GlyphNotFoundError);
    now += 59_000;
    await expect(instance.getIdentity("abc")).rejects.toBeInstanceOf(GlyphNotFoundError);
    expect(calls).toHaveLength(1);

    status = 200;
    now += 1_001;
    await expect(instance.getIdentity("abc")).resolves.toMatchObject({ data: { identity: "abc" } });
    expect(calls).toHaveLength(2);
  });
});

describe("glyph client failures", () => {
  it("retries a rate limit once, honouring Retry-After", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const { instance, calls } = client(
      () => {
        attempts += 1;
        return attempts === 1
          ? new Response(null, { status: 429, headers: { "Retry-After": "0" } })
          : jsonResponse({ tick: 1 });
      },
      { sleep: async (milliseconds) => void sleeps.push(milliseconds) },
    );

    await expect(instance.getStatus()).resolves.toMatchObject({ data: { tick: 1 } });
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([0]);
  });

  it("surfaces a 429 as a typed retryable error", async () => {
    const { instance } = client(
      () => new Response(null, { status: 429, headers: { "Retry-After": "2" } }),
      { maxAttempts: 1 },
    );
    const error = await instance.getStatus().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GlyphRateLimitError);
    expect((error as GlyphRateLimitError).retryAfterMs).toBe(2_000);
  });

  it("retries 5xx then raises an unavailable error", async () => {
    const { instance, calls } = client(() => new Response(null, { status: 503 }));
    await expect(instance.getStatus()).rejects.toBeInstanceOf(GlyphUnavailableError);
    expect(calls).toHaveLength(2);
  });

  it("maps a transport failure and does not retry a schema failure", async () => {
    const network = client(
      () => {
        throw new TypeError("getaddrinfo ENOTFOUND");
      },
      { maxAttempts: 2 },
    );
    await expect(network.instance.getStatus()).rejects.toBeInstanceOf(GlyphTransportError);
    expect(network.calls).toHaveLength(2);

    const schema = client(() => jsonResponse({ ticks: "nope" }));
    await expect(schema.instance.getTicks()).rejects.toBeInstanceOf(GlyphProtocolError);
    expect(schema.calls).toHaveLength(1);
  });

  it("times out a hanging request", async () => {
    vi.useFakeTimers();
    try {
      const { instance } = client(
        (call) => {
          const { promise, reject } = Promise.withResolvers<Response>();
          const signal = call.init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
          return promise;
        },
        { timeoutMs: 5, maxAttempts: 1 },
      );
      const assertion = expect(instance.getHealth()).rejects.toBeInstanceOf(GlyphTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an upstream redirect instead of following it", async () => {
    const { instance, calls } = client(
      () => new Response(null, { status: 302, headers: { Location: "https://evil.test" } }),
    );
    await expect(instance.getHealth()).rejects.toBeInstanceOf(GlyphProtocolError);
    expect(calls).toHaveLength(1);
  });

  it("opens the circuit after five failures and refuses further requests", async () => {
    let now = 1_000;
    const { instance, calls } = client(
      () => {
        throw new TypeError("upstream down");
      },
      { now: () => now, maxAttempts: 1 },
    );

    for (let failure = 0; failure < 5; failure += 1) {
      await expect(instance.getHealth()).rejects.toBeInstanceOf(GlyphTransportError);
    }
    expect(calls).toHaveLength(5);

    await expect(instance.getHealth()).rejects.toBeInstanceOf(GlyphCircuitOpenError);
    expect(calls).toHaveLength(5);

    now += 30_001;
    await expect(instance.getHealth()).rejects.toBeInstanceOf(GlyphTransportError);
    expect(calls).toHaveLength(6);
  });
});
