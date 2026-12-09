import { pack } from "msgpackr";
import { describe, expect, it } from "vitest";
import { type ScoreRequest, ScorerHttpClient } from "../../src/scoring/client.ts";
import {
  ScorerInputError,
  ScorerProtocolError,
  ScorerTimeoutError,
  ScorerTransportError,
} from "../../src/scoring/errors.ts";
import {
  type MockHandler,
  MockScorer,
  msgpackResponse,
  scoredBody,
  scoredResponse,
  statusResponse,
} from "./mock-scorer.ts";

function request(overrides: Partial<ScoreRequest> = {}): ScoreRequest {
  return {
    schema: 1,
    request_id: "req-1",
    algorithm: "bpp9000",
    task: {
      task_id: `glyph-task-v1:${"ab".repeat(32)}`,
      task_hash: new Uint8Array(32).fill(1),
      epoch: 243,
      mining_seed: new Uint8Array(32).fill(0xcd),
      anchor_tick_digest: new Uint8Array(32).fill(7),
      shift_limit: 6,
      max_mutations: 255,
      targets: new Uint8Array(8_766).fill(1),
    },
    parent: { ann: new Uint8Array(34_816), shift: 2 },
    public_key: new Uint8Array(32).fill(9),
    nonce: new Uint8Array(32).fill(3),
    deadline_ms: 5_000,
    ...overrides,
  };
}

function client(handler: MockHandler, options = {}) {
  const scorer = new MockScorer(handler);
  const http = new ScorerHttpClient({
    baseUrl: "http://scorer.internal:4100/",
    fetch: scorer.fetch,
    sleep: async () => undefined,
    random: () => 0.5,
    ...options,
  });
  return { scorer, http };
}

describe("scorer HTTP client", () => {
  it("sends MessagePack and parses a scored result", async () => {
    const { scorer, http } = client((call) => scoredResponse(call.requests[0] as ScoreRequest));
    const result = await http.score(request());
    expect(result.status).toBe("scored");
    expect(result.score).toBe(5_690);
    expect(result.parentError).toBe(5_884);
    expect(result.parentShift).toBe(0);
    expect(scorer.calls).toHaveLength(1);
    expect(scorer.calls[0]?.path).toBe("/v1/score");
  });

  it("returns validation statuses without throwing", async () => {
    const { http } = client((call) =>
      statusResponse(call.requests[0] as ScoreRequest, "invalid_nonce"),
    );
    const result = await http.score(request());
    expect(result.status).toBe("invalid_nonce");
    expect(result.error).toEqual({
      code: "invalid_nonce",
      message: "scorer reported invalid_nonce",
    });
  });

  it("rejects a schema other than 1", async () => {
    const { http } = client((call) => {
      const body = scoredBody(call.requests[0] as ScoreRequest);
      body.schema = 2;
      return msgpackResponse(body);
    });
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerProtocolError);
  });

  it("rejects an echoed request id or task id that differs", async () => {
    const { http } = client((call) => {
      const body = scoredBody(call.requests[0] as ScoreRequest);
      body.request_id = "other";
      return msgpackResponse(body);
    });
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerProtocolError);

    const second = client((call) => {
      const body = scoredBody(call.requests[0] as ScoreRequest);
      body.task_id = "other";
      return msgpackResponse(body);
    });
    await expect(second.http.score(request())).rejects.toBeInstanceOf(ScorerProtocolError);
  });

  it("rejects a scored result with inconsistent ranking_key", async () => {
    const { http } = client((call) =>
      msgpackResponse(scoredBody(call.requests[0] as ScoreRequest, { rankingKey: 1 })),
    );
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerProtocolError);
  });

  it("rejects a half-reported parent rating", async () => {
    const { http } = client((call) => {
      const body = scoredBody(call.requests[0] as ScoreRequest);
      body.parent_error = 5_884;
      return msgpackResponse(body);
    });
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerProtocolError);
  });

  it("retries 5xx and then succeeds", async () => {
    let attempts = 0;
    const { scorer, http } = client((call) => {
      attempts += 1;
      if (attempts < 3) {
        return msgpackResponse(
          { schema: 1, status: "internal", error: { code: "internal", message: "boom" } },
          500,
        );
      }
      return scoredResponse(call.requests[0] as ScoreRequest);
    });
    const result = await http.score(request());
    expect(result.status).toBe("scored");
    expect(scorer.calls).toHaveLength(3);
  });

  it("gives up after the configured attempts", async () => {
    const { scorer, http } = client(
      () =>
        msgpackResponse(
          { schema: 1, status: "internal", error: { code: "internal", message: "boom" } },
          500,
        ),
      { maxAttempts: 2 },
    );
    await expect(http.score(request())).rejects.toMatchObject({
      name: "ScorerHttpError",
      status: 500,
      code: "internal",
    });
    expect(scorer.calls).toHaveLength(2);
  });

  it("honours Retry-After on 429", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const scorer = new MockScorer((call) => {
      attempts += 1;
      if (attempts === 1) {
        return msgpackResponse(
          { schema: 1, status: "invalid_request", error: { code: "busy", message: "busy" } },
          429,
          { "Retry-After": "1" },
        );
      }
      return scoredResponse(call.requests[0] as ScoreRequest);
    });
    const http = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      fetch: scorer.fetch,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });
    await expect(http.score(request())).resolves.toMatchObject({ status: "scored" });
    expect(sleeps).toEqual([1_000]);
    expect(scorer.calls).toHaveLength(2);
  });

  it("maps 504 to a timeout error", async () => {
    const { http } = client((call) =>
      statusResponse(call.requests[0] as ScoreRequest, "deadline_exceeded", 504),
    );
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerTimeoutError);
  });

  it("rejects a malformed body or wrong media type", async () => {
    const { http } = client(
      () =>
        new Response(new Uint8Array([0xc1]), {
          status: 200,
          headers: { "Content-Type": "application/x-msgpack" },
        }),
    );
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerProtocolError);

    const wrongType = client(
      (call) =>
        new Response(packBody(scoredBody(call.requests[0] as ScoreRequest)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(wrongType.http.score(request())).rejects.toBeInstanceOf(ScorerProtocolError);
  });

  it("does not retry a scored-request timeout", async () => {
    let calls = 0;
    const http = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      timeoutMs: 10,
      maxAttempts: 3,
      fetch: (_url, init) => {
        calls += 1;
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason);
        });
        return promise;
      },
    });
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerTimeoutError);
    expect(calls).toBe(1);
  });

  it("retries a transient transport failure", async () => {
    let attempts = 0;
    const scorer = new MockScorer((call) => scoredResponse(call.requests[0] as ScoreRequest));
    const fetchImpl = async (url: string, init?: RequestInit) => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("connect ECONNREFUSED");
      return scorer.fetch(url, init);
    };
    const http = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      fetch: fetchImpl,
      sleep: async () => undefined,
    });
    await expect(http.score(request())).resolves.toMatchObject({ status: "scored" });
    expect(attempts).toBe(2);
  });

  it("enforces the response size limit", async () => {
    const { http } = client((call) => scoredResponse(call.requests[0] as ScoreRequest), {
      maxResponseBytes: 32,
    });
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerProtocolError);
  });

  it("parses health and readiness", async () => {
    const body = JSON.stringify({
      status: "ok",
      scorer_version: "0.1.0+g0123456789ab",
      backend: "avx512",
    });
    const health = new MockScorer(() => new Response(body, { status: 200 }));
    const http = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      fetch: health.fetch,
    });
    await expect(http.health()).resolves.toEqual({
      status: "ok",
      scorerVersion: "0.1.0+g0123456789ab",
      backend: "avx512",
    });

    const readyBody = JSON.stringify({
      status: "ready",
      scorer_version: "0.1.0+g0123456789ab",
      backend: "avx512",
      algorithms: ["bpp9000"],
      workers: 8,
    });
    const ready = new MockScorer(() => new Response(readyBody, { status: 200 }));
    const readyHttp = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      fetch: ready.fetch,
    });
    await expect(readyHttp.ready()).resolves.toMatchObject({ ready: true, workers: 8 });

    const notReady = new MockScorer(
      () =>
        new Response(JSON.stringify({ status: "not_ready", reason: "initializing" }), {
          status: 503,
        }),
    );
    const notReadyHttp = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      fetch: notReady.fetch,
    });
    await expect(notReadyHttp.ready()).resolves.toEqual({
      ready: false,
      reason: "initializing",
    });
  });

  it("never puts request secrets in error messages", async () => {
    const nonce = new Uint8Array(32).fill(0xa7);
    const publicKey = new Uint8Array(32).fill(0xb3);
    const { http } = client(() => new Response(new Uint8Array([0xc1]), { status: 200 }));
    const error = await http
      .score(request({ nonce, public_key: publicKey }))
      .then(() => undefined)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ScorerProtocolError);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).not.toContain(Buffer.from(nonce).toString("hex"));
    expect(message).not.toContain(Buffer.from(publicKey).toString("hex"));
  });

  it("validates a batch and keeps item identity", async () => {
    const { scorer, http } = client((call) => {
      return msgpackResponse({
        schema: 1,
        results: call.requests.map((entry) => scoredBody(entry)),
      });
    });
    const results = await http.scoreBatch([
      request({ request_id: "one" }),
      request({ request_id: "two" }),
    ]);
    expect(results.map((entry) => entry.requestId)).toEqual(["one", "two"]);
    expect(scorer.calls).toHaveLength(1);
  });

  it("rejects duplicate batch request ids locally", async () => {
    const { http } = client(() => scoredResponse(request()));
    await expect(http.scoreBatch([request(), request()])).rejects.toBeInstanceOf(ScorerInputError);
  });

  it("classifies unreachable endpoints as transport errors", async () => {
    const http = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      maxAttempts: 1,
      fetch: async () => {
        throw new TypeError("connect ECONNREFUSED");
      },
    });
    await expect(http.score(request())).rejects.toBeInstanceOf(ScorerTransportError);
  });
});

function packBody(value: unknown): Uint8Array {
  return new Uint8Array(pack(value));
}
