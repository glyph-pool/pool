import { afterEach, describe, expect, it } from "vitest";
import {
  type AntSubmit,
  createProviderClient,
  ProviderConflict,
  ProviderValidation,
  type SolutionReceipt,
  type SolutionVerdict,
  submissionIdempotencyKey,
} from "../../src/provider/index.ts";
import { IDENTITY, TOKEN } from "./fixtures.ts";
import {
  header,
  jsonBody,
  type MockHandler,
  type MockServer,
  requestAt,
  sendJson,
  sendProblem,
  startMockServer,
} from "./mock-server.ts";

const servers: MockServer[] = [];
const NONCE = "ab".repeat(32);
const DEDUP_ID = "ant-0123456789abcdef";

const submission: AntSubmit = {
  epoch: 243,
  identity: IDENTITY,
  parentTick: 0,
  parentIndex: 4_294_967_295,
  anchorTick: 93_225_924,
  claimedScore: 4_200,
  nonce: NONCE,
};

const verdict: SolutionVerdict = {
  mode: "live",
  dedupId: DEDUP_ID,
  status: "accepted",
  verdict: "accepted",
  verdictCode: 0,
  epoch: 243,
  receivedTick: 93_225_930,
  hosted: true,
};

const receipt: SolutionReceipt = {
  dedupId: DEDUP_ID,
  epoch: 243,
  identity: IDENTITY,
  source: "ant-bus",
  seed: "0000000000000000",
  nonce: NONCE,
  status: "scored",
  stagedAt: "2026-12-09T12:30:00Z",
  onchain: {
    tick: 93_225_931,
    index: 2,
    depth: 1,
    committedSeenAt: "2026-12-09T12:30:01Z",
  },
};

async function server(handler: MockHandler): Promise<MockServer> {
  const instance = await startMockServer(handler);
  servers.push(instance);
  return instance;
}

function client(baseUrl: string, maxAttempts = 1) {
  return createProviderClient({
    baseUrl,
    token: TOKEN,
    maxAttempts,
    retryBaseDelayMs: 10,
    random: () => 0,
    sleep: async () => {},
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (instance) => await instance.close()));
});

describe("solution submission", () => {
  it("retries the same payload with the same idempotency key", async () => {
    let calls = 0;
    const mock = await server((request, response) => {
      expect(request.path).toBe("/v1/ant/solutions");
      calls += 1;
      if (calls === 1) {
        sendProblem(response, 503, "queue unavailable");
        return;
      }
      sendJson(response, 200, verdict);
    });
    const provider = client(mock.baseUrl, 2);

    const result = await provider.submitSolution(submission, {
      idempotencyKey: "ant-0192ab",
    });

    expect(result).toEqual(verdict);
    expect(mock.requests).toHaveLength(2);
    const first = requestAt(mock.requests, 0);
    const second = requestAt(mock.requests, 1);
    expect(header(first, "idempotency-key")).toBe("ant-0192ab");
    expect(header(second, "idempotency-key")).toBe("ant-0192ab");
    expect(header(first, "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(first, "content-type")).toBe("application/json");
    const firstBody = jsonBody<AntSubmit>(first);
    const secondBody = jsonBody<AntSubmit>(second);
    expect(firstBody).toEqual(submission);
    expect(secondBody).toEqual(submission);
    expect(firstBody).not.toHaveProperty("$schema");
    expect(first.body).toBe(second.body);
  });

  it("keeps the payload and key stable when the same submission is retried", async () => {
    const mock = await server((_request, response) => {
      sendJson(response, 200, verdict);
    });
    const provider = client(mock.baseUrl);

    await provider.submitSolution(submission, { idempotencyKey: "ant-0192ab" });
    await provider.submitSolution(submission, { idempotencyKey: "ant-0192ab" });

    expect(mock.requests).toHaveLength(2);
    expect(header(requestAt(mock.requests, 0), "idempotency-key")).toBe("ant-0192ab");
    expect(header(requestAt(mock.requests, 1), "idempotency-key")).toBe("ant-0192ab");
    expect(requestAt(mock.requests, 0).body).toBe(requestAt(mock.requests, 1).body);
  });

  it("derives a deterministic idempotency key when the caller supplies none", async () => {
    const mock = await server((_request, response) => {
      sendJson(response, 200, verdict);
    });
    const provider = client(mock.baseUrl);
    const expected = submissionIdempotencyKey(submission);

    await provider.submitSolution(submission);
    await provider.submitSolution(submission);

    expect(expected).toMatch(/^ant-[0-9a-f]{32}$/);
    expect(header(requestAt(mock.requests, 0), "idempotency-key")).toBe(expected);
    expect(header(requestAt(mock.requests, 1), "idempotency-key")).toBe(expected);
  });

  it("maps a stale epoch 409 to ProviderConflict without retrying", async () => {
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      sendProblem(response, 409, "epoch 242 is stale");
    });
    const provider = client(mock.baseUrl, 5);

    await expect(provider.submitSolution(submission)).rejects.toBeInstanceOf(ProviderConflict);
    expect(calls).toBe(1);
  });

  it("rejects an invalid nonce locally", async () => {
    const mock = await server((_request, response) => {
      sendProblem(response, 500, "must not be called");
    });
    const provider = client(mock.baseUrl);

    await expect(
      provider.submitSolution({ ...submission, nonce: "not-a-nonce" }),
    ).rejects.toBeInstanceOf(ProviderValidation);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("solution lookup", () => {
  it("posts dedup IDs with the optional publishing flag", async () => {
    const mock = await server((request, response) => {
      if (request.method === "POST") {
        const body = jsonBody<{ dedupIds: string[]; withPublishing?: boolean }>(request);
        expect(body).toEqual({ dedupIds: [DEDUP_ID], withPublishing: true });
        expect(header(request, "idempotency-key")).toMatch(/^lookup-[0-9a-f]{32}$/);
        sendJson(response, 200, { count: 1, solutions: [receipt] });
        return;
      }
      sendProblem(response, 404, "not found");
    });
    const provider = client(mock.baseUrl);

    const lookup = await provider.lookupSolutions([DEDUP_ID], { withPublishing: true });

    expect(lookup.count).toBe(1);
    expect(lookup.solutions?.[0]?.status).toBe("scored");
    expect(lookup.solutions?.[0]?.onchain?.index).toBe(2);
  });

  it("fetches one receipt and forwards withPublishing", async () => {
    const mock = await server((request, response) => {
      expect(request.path).toBe(`/v1/ant/solutions/${DEDUP_ID}`);
      expect(request.query.get("withPublishing")).toBe("true");
      sendJson(response, 200, receipt);
    });
    const provider = client(mock.baseUrl);

    const solution = await provider.getSolution(DEDUP_ID, { withPublishing: true });

    expect(solution.dedupId).toBe(DEDUP_ID);
    expect(solution.nonce).toBe(NONCE);
    expect(solution.onchain?.tick).toBe(93_225_931);
  });

  it("rejects invalid or unusable idempotency keys locally", async () => {
    const mock = await server((_request, response) => {
      sendProblem(response, 500, "must not be called");
    });
    const provider = client(mock.baseUrl);

    await expect(
      provider.submitSolution(submission, { idempotencyKey: " " }),
    ).rejects.toBeInstanceOf(ProviderValidation);
    await expect(
      provider.submitSolution(submission, { idempotencyKey: "key\r\nx-injected: 1" }),
    ).rejects.toBeInstanceOf(ProviderValidation);
    await expect(
      provider.submitSolution(submission, { idempotencyKey: "k".repeat(257) }),
    ).rejects.toBeInstanceOf(ProviderValidation);
    expect(mock.requests).toHaveLength(0);
  });

  it("rejects empty or oversized dedup IDs locally", async () => {
    const mock = await server((_request, response) => {
      sendProblem(response, 500, "must not be called");
    });
    const provider = client(mock.baseUrl);

    await expect(provider.lookupSolutions([""])).rejects.toBeInstanceOf(ProviderValidation);
    await expect(provider.lookupSolutions([])).rejects.toBeInstanceOf(ProviderValidation);
    await expect(provider.lookupSolutions(["a".repeat(129)])).rejects.toBeInstanceOf(
      ProviderValidation,
    );
    await expect(provider.getSolution("")).rejects.toBeInstanceOf(ProviderValidation);
    expect(mock.requests).toHaveLength(0);
  });

  it("accepts an opaque provider dedup reference for lookup and detail", async () => {
    const providerReference = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const opaqueReceipt: SolutionReceipt = { ...receipt, dedupId: providerReference };
    const mock = await server((request, response) => {
      if (request.method === "POST") {
        const body = jsonBody<{ dedupIds: string[] }>(request);
        expect(body.dedupIds).toEqual([providerReference]);
        sendJson(response, 200, { count: 1, solutions: [opaqueReceipt] });
        return;
      }
      expect(request.path).toBe(`/v1/ant/solutions/${providerReference}`);
      sendJson(response, 200, opaqueReceipt);
    });
    const provider = client(mock.baseUrl);

    const lookup = await provider.lookupSolutions([providerReference]);
    expect(lookup.solutions?.[0]?.dedupId).toBe(providerReference);

    const detail = await provider.getSolution(providerReference);
    expect(detail.dedupId).toBe(providerReference);
  });
});
