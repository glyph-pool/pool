import { afterEach, describe, expect, it } from "vitest";
import {
  type AntAnchor,
  type AntContext,
  type AntParentAnn,
  type AntPrediction,
  type AntRootAnn,
  type AntTaskData,
  type Assignments,
  type ComputorsMine,
  createProviderClient,
  ProviderAuthError,
  type ProviderClientOptions,
  ProviderConflict,
  ProviderNotFound,
  ProviderProtocol,
  ProviderUnavailable,
  ProviderValidation,
  type ServiceStatus,
  type Tenant,
} from "../../src/provider/index.ts";
import { IDENTITY, loadFixture, TOKEN } from "./fixtures.ts";
import {
  header,
  type MockHandler,
  type MockServer,
  requestAt,
  sendEmpty,
  sendJson,
  sendProblem,
  startMockServer,
} from "./mock-server.ts";

const servers: MockServer[] = [];

async function server(handler: MockHandler): Promise<MockServer> {
  const instance = await startMockServer(handler);
  servers.push(instance);
  return instance;
}

function client(
  baseUrl: string,
  options: Partial<Omit<ProviderClientOptions, "baseUrl" | "token">> = {},
) {
  return createProviderClient({
    baseUrl,
    token: TOKEN,
    maxAttempts: 1,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 30_000,
    random: () => 0.5,
    sleep: async () => {},
    ...options,
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (instance) => await instance.close()));
});

describe("provider HTTP client", () => {
  it("sends bearer auth and returns validated epoch context", async () => {
    const contextFixture = loadFixture<AntContext>("context");
    const mock = await server((_request, response) => {
      sendJson(response, 200, contextFixture, { ETag: '"ctx-243"' });
    });
    const provider = client(mock.baseUrl);

    const result = await provider.context();

    expect(result.notModified).toBe(false);
    if (result.notModified) {
      throw new Error("expected a context body");
    }
    expect(result.data.epoch).toBe(243);
    expect(result.data.networkEpoch).toBe(243);
    expect(result.data.threshold).toBe(4_350);
    expect(result.data.freshnessWindowTicks).toBe(15_000);
    expect(result.data.nonceRules.kMin).toBe(0);
    expect(result.data.nonceRules.kMax).toBe(255);
    expect(result.data.phase?.name).toBe("mining");
    expect(result.etag).toBe('"ctx-243"');
    expect(result.tick).toBeNull();

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.method).toBe("GET");
    expect(mock.requests[0]?.path).toBe("/v1/ant/context");
    expect(header(requestAt(mock.requests, 0), "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(result.data)).not.toContain(TOKEN);
  });

  it("supports conditional reads and 304 responses", async () => {
    const mock = await server((request, response) => {
      expect(header(request, "if-none-match")).toBe('"ctx-243"');
      sendEmpty(response, 304, { ETag: '"ctx-243"', "X-Ant-Tick": "93225925" });
    });
    const provider = client(mock.baseUrl);

    const result = await provider.context({ etag: '"ctx-243"' });

    expect(result.notModified).toBe(true);
    expect(result.status).toBe(304);
    expect(result.etag).toBe('"ctx-243"');
    expect(result.tick).toBe(93_225_925);
  });

  it("parses the live assignment and computor snapshots", async () => {
    const assignmentsFixture = loadFixture<Assignments>("assignments");
    const computorsFixture = loadFixture<ComputorsMine>("computors");
    const mock = await server((request, response) => {
      if (request.path === "/v1/pool/assignments") {
        sendJson(response, 200, assignmentsFixture);
        return;
      }
      if (request.path === "/computors/mine") {
        sendJson(response, 200, computorsFixture);
        return;
      }
      sendProblem(response, 404, "not found");
    });
    const provider = client(mock.baseUrl);

    const assignments = await provider.assignments();
    expect(assignments.notModified).toBe(false);
    if (assignments.notModified) {
      throw new Error("expected assignments");
    }
    expect(assignments.data.epoch).toBe(243);
    expect(assignments.data.miningLimit).toBe(180);
    expect(assignments.data.seeds).toHaveLength(180);
    expect(assignments.data.seeds?.every((seed) => seed.live && seed.shouldMineFor)).toBe(true);
    expect(assignments.data.seeds?.some((seed) => seed.effectiveBcScore < 0)).toBe(true);

    const computors = await provider.computorsMine();
    expect(computors.count).toBe(180);
    expect(computors.identities).toHaveLength(180);
    expect(computors.identities?.[0]?.stage).toBe("hosted");
    expect(computors.identities?.[0]?.live).toBe(true);
  });

  it("requests task data for the anchor tick and validates the target frame", async () => {
    const taskDataFixture = loadFixture<AntTaskData>("task-data");
    const mock = await server((request, response) => {
      expect(request.path).toBe("/v1/ant/task-data");
      expect(request.query.get("anchorTick")).toBe("93225924");
      sendJson(response, 200, taskDataFixture);
    });
    const provider = client(mock.baseUrl);

    const taskData = await provider.taskData(93_225_924);

    expect(taskData.valid).toBe(true);
    expect(taskData.anchorTick).toBe(93_225_924);
    expect(taskData.shiftLimit).toBe(6);
    expect(taskData.targets).toHaveLength(8_766);
    expect(taskData.targets).toMatch(/^[01]+$/);
  });

  it("returns the root ANN with its exact byte length", async () => {
    const rootFixture = loadFixture<AntRootAnn>("root-ann");
    const mock = await server((request, response) => {
      expect(request.path).toBe(`/v1/ant/roots/${IDENTITY}/ann`);
      sendJson(response, 200, rootFixture);
    });
    const provider = client(mock.baseUrl);

    const root = await provider.rootAnn(IDENTITY);

    expect(root.identity).toBe(IDENTITY);
    expect(root.annBytes).toBe(34_816);
    expect(root.annHex).toHaveLength(69_632);
    expect(Buffer.from(root.annHex, "hex").byteLength).toBe(34_816);
    expect(root.rootRecordScore).toBe(4_294_967_295);
  });

  it("rejects a root ANN whose hex length disagrees with annBytes", async () => {
    const rootFixture = loadFixture<AntRootAnn>("root-ann");
    const mock = await server((_request, response) => {
      sendJson(response, 200, { ...rootFixture, annBytes: rootFixture.annBytes + 1 });
    });
    const provider = client(mock.baseUrl);

    await expect(provider.rootAnn(IDENTITY)).rejects.toBeInstanceOf(ProviderProtocol);
  });

  it("maps HTTP failures to typed errors and redacts the token", async () => {
    const mock = await server((request, response) => {
      switch (request.path) {
        case "/v1/tenant":
          sendProblem(response, 401, `bad token ${TOKEN}`);
          return;
        case "/v1/ant/context":
          sendProblem(response, 422, "targets are invalid");
          return;
        case "/v1/ant/anchor":
          sendProblem(response, 404, "anchor not found");
          return;
        case "/v1/ant/prediction":
          sendProblem(response, 409, "stale epoch");
          return;
        default:
          sendProblem(response, 418, "unexpected");
      }
    });
    const provider = client(mock.baseUrl);

    const authError = await provider.tenant().catch((error: unknown) => error);
    expect(authError).toBeInstanceOf(ProviderAuthError);
    expect((authError as ProviderAuthError).status).toBe(401);
    expect((authError as ProviderAuthError).message).not.toContain(TOKEN);
    expect((authError as ProviderAuthError).problem?.detail).not.toContain(TOKEN);
    expect((authError as ProviderAuthError).problem?.detail).toContain("[redacted]");

    await expect(provider.context()).rejects.toBeInstanceOf(ProviderValidation);
    await expect(provider.anchor()).rejects.toBeInstanceOf(ProviderNotFound);
    await expect(provider.prediction()).rejects.toBeInstanceOf(ProviderConflict);
    expect(mock.requests).toHaveLength(4);
  });

  it("does not retry authentication failures", async () => {
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      sendProblem(response, 403, "forbidden");
    });
    const provider = client(mock.baseUrl, { maxAttempts: 6 });

    await expect(provider.tenant()).rejects.toBeInstanceOf(ProviderAuthError);
    expect(calls).toBe(1);
  });

  it("honours Retry-After for 429 and then succeeds", async () => {
    const tenantFixture: Tenant = { tenant: "glyphpool", float: 3_000_000, source: "tenant" };
    const retryDelays: number[] = [];
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      if (calls === 1) {
        sendProblem(response, 429, "slow down", { "Retry-After": "1" });
        return;
      }
      sendJson(response, 200, tenantFixture);
    });
    const provider = client(mock.baseUrl, {
      maxAttempts: 2,
      sleep: async (milliseconds) => {
        retryDelays.push(milliseconds);
      },
    });

    const tenant = await provider.tenant();

    expect(tenant.tenant).toBe("glyphpool");
    expect(calls).toBe(2);
    expect(retryDelays).toEqual([1_000]);
  });

  it("honours an HTTP-date Retry-After", async () => {
    const tenantFixture: Tenant = { tenant: "glyphpool", float: 3_000_000, source: "tenant" };
    const retryDelays: number[] = [];
    const fixedNow = 1_700_000_000_000;
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      if (calls === 1) {
        sendProblem(response, 429, "slow down", {
          "Retry-After": new Date(fixedNow + 3_000).toUTCString(),
        });
        return;
      }
      sendJson(response, 200, tenantFixture);
    });
    const provider = client(mock.baseUrl, {
      maxAttempts: 2,
      now: () => fixedNow,
      sleep: async (milliseconds) => {
        retryDelays.push(milliseconds);
      },
    });

    const tenant = await provider.tenant();

    expect(tenant.tenant).toBe("glyphpool");
    expect(calls).toBe(2);
    expect(retryDelays).toEqual([3_000]);
  });

  it("retries a 425 Too Early response", async () => {
    const tenantFixture: Tenant = { tenant: "glyphpool", float: 3_000_000, source: "tenant" };
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      if (calls === 1) {
        sendProblem(response, 425, "too early");
        return;
      }
      sendJson(response, 200, tenantFixture);
    });
    const provider = client(mock.baseUrl, { maxAttempts: 2 });

    const tenant = await provider.tenant();

    expect(tenant.tenant).toBe("glyphpool");
    expect(calls).toBe(2);
  });

  it("forwards the supplied correlation request id", async () => {
    const status: ServiceStatus = { mode: "live" };
    const mock = await server((request, response) => {
      expect(header(request, "x-request-id")).toBe("req-abc");
      sendJson(response, 200, status);
    });
    const provider = client(mock.baseUrl);

    await expect(provider.status({ requestId: "req-abc" })).resolves.toEqual(status);
  });

  it("uses full-jitter exponential backoff for 503", async () => {
    const tenantFixture: Tenant = { tenant: "glyphpool", float: 3_000_000, source: "tenant" };
    const retryDelays: number[] = [];
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      if (calls < 3) {
        sendProblem(response, 503, "temporarily unavailable");
        return;
      }
      sendJson(response, 200, tenantFixture);
    });
    const provider = client(mock.baseUrl, {
      maxAttempts: 3,
      retryBaseDelayMs: 100,
      random: () => 0.5,
      sleep: async (milliseconds) => {
        retryDelays.push(milliseconds);
      },
    });

    const tenant = await provider.tenant();

    expect(tenant.tenant).toBe("glyphpool");
    expect(calls).toBe(3);
    expect(retryDelays).toEqual([50, 100]);
  });

  it("gives up after the configured attempts with ProviderUnavailable", async () => {
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      sendProblem(response, 500, "internal error");
    });
    const provider = client(mock.baseUrl, { maxAttempts: 3 });

    await expect(provider.status()).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(calls).toBe(3);
  });

  it("does not retry a malformed 2xx body", async () => {
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{not json");
    });
    const provider = client(mock.baseUrl, { maxAttempts: 4 });

    await expect(provider.status()).rejects.toBeInstanceOf(ProviderProtocol);
    expect(calls).toBe(1);
  });

  it("enforces the request timeout", async () => {
    const mock = await server(() => {
      // Deliberately never respond.
    });
    const provider = client(mock.baseUrl, { timeoutMs: 25, maxAttempts: 1 });
    const started = Date.now();

    await expect(provider.status()).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("rejects a JSON body beyond the configured byte limit", async () => {
    let calls = 0;
    const mock = await server((_request, response) => {
      calls += 1;
      sendJson(response, 200, { mode: "live", padding: "x".repeat(100) });
    });
    const provider = client(mock.baseUrl, { maxJsonBytes: 16, maxAttempts: 4 });

    await expect(provider.status()).rejects.toBeInstanceOf(ProviderProtocol);
    expect(calls).toBe(1);
  });

  it("validates local inputs without making a request", async () => {
    const mock = await server((_request, response) => {
      sendProblem(response, 500, "should not be called");
    });
    const provider = client(mock.baseUrl);

    await expect(provider.taskData(-1)).rejects.toBeInstanceOf(ProviderValidation);
    await expect(provider.parentAnn(1, -1)).rejects.toBeInstanceOf(ProviderValidation);
    await expect(provider.rootAnn("short")).rejects.toBeInstanceOf(ProviderValidation);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("provider resource reads", () => {
  it("decodes the anchor, parent ANN, prediction, balance, ids and rig reads", async () => {
    const anchorFixture = loadFixture<AntAnchor>("anchor");
    const parentAnn: AntParentAnn = {
      mode: "live",
      parentTick: 93_225_924,
      parentIndex: 1,
      epoch: 243,
      status: "ok",
      annBytes: 4,
      annHex: "00010203",
    };
    const prediction: AntPrediction = {
      epoch: 243,
      observedTick: 93_225_900,
      observedAt: "2026-12-09T12:00:00Z",
      networkTick: 93_225_925,
      baseHour: 40_823,
      nextHour: 40_824,
      switched: true,
      switchTick: 93_200_000,
      switchFirstHour: 40_800,
      firstOpenHour: 40_824,
      computorsQualified: 676,
      qualified: 180,
      rules: {
        threshold: 8_760,
        switchComputors: 1,
        switchCloseHours: 6,
        deadlineSeconds: 3_600,
        minCorrect: 50,
        maxHours: 8_760,
        accuracyOne: 1_000_000,
        epochEndHour: 40_999,
        coreVersion: "1.316.0",
      },
    };
    const mock = await server((request, response) => {
      if (request.path === "/v1/ant/anchor") {
        expect(request.query.get("tick")).toBe("93225925");
        sendJson(response, 200, anchorFixture);
        return;
      }
      if (request.path === "/v1/ant/parents/93225924/1/ann") {
        sendJson(response, 200, parentAnn);
        return;
      }
      if (request.path === "/v1/ant/prediction") {
        sendJson(response, 200, prediction);
        return;
      }
      if (request.path === `/v1/ant/balance/${IDENTITY}`) {
        sendJson(response, 200, {
          identity: IDENTITY,
          epoch: 243,
          tick: 93_225_925,
          balance: 3_000_000,
          found: true,
        });
        return;
      }
      if (request.path === "/v1/ids/batches") {
        sendJson(response, 200, {
          partner: "glyphpool",
          epoch: 243,
          batches: [
            {
              label: "glyphpool",
              addedAt: "2026-12-09T12:00:00Z",
              ids: 180,
              issued: 0,
              entered: 180,
              archived: 0,
            },
          ],
        });
        return;
      }
      if (request.path === `/v1/ids/batches/${encodeURIComponent("glyphpool")}`) {
        sendJson(response, 200, {
          partner: "glyphpool",
          label: "glyphpool",
          count: 1,
          identities: [IDENTITY],
        });
        return;
      }
      if (request.path === "/v1/rigs/errors") {
        expect(request.query.get("kind")).toBe("work_starved");
        sendJson(response, 200, {
          tenant: "glyphpool",
          rows: [
            {
              rig: "farm/rig-1",
              kind: "work_starved",
              detail: "no jobs",
              reportedAt: "2026-12-09T12:00:00Z",
              open: true,
              count: 2,
            },
          ],
        });
        return;
      }
      if (request.path === "/v1/rigs/whoami") {
        sendJson(response, 200, {
          tenant: "glyphpool",
          scope: "partner",
          keyId: "key-1",
          wallets: [],
          pools: ["glyphpool"],
        });
        return;
      }
      sendProblem(response, 404, "not found");
    });
    const provider = client(mock.baseUrl);

    const anchor = await provider.anchor({ tick: 93_225_925 });
    expect(anchor.status).toBe("ok");
    expect(anchor.tick).toBe(93_225_924);
    expect(anchor.digest).toHaveLength(64);

    const parent = await provider.parentAnn(93_225_924, 1);
    expect(parent.annBytes).toBe(4);
    expect(parent.annHex).toBe("00010203");

    const phasePrediction = await provider.prediction();
    expect(phasePrediction.rules?.coreVersion).toBe("1.316.0");
    expect(phasePrediction.qualified).toBe(180);

    const balance = await provider.balance(IDENTITY);
    expect(balance.balance).toBe(3_000_000);
    expect(balance.found).toBe(true);

    const batches = await provider.idBatches();
    expect(batches.batches?.[0]?.entered).toBe(180);

    const batch = await provider.idBatch("glyphpool");
    expect(batch.identities).toEqual([IDENTITY]);

    const errors = await provider.rigErrors({ kind: "work_starved" });
    expect(errors.rows?.[0]?.open).toBe(true);

    const whoami = await provider.rigWhoami();
    expect(whoami.scope).toBe("partner");
  });

  it("passes the tree cursor and ETag through", async () => {
    const mock = await server((request, response) => {
      expect(request.path).toBe(`/v1/ant/tree/${IDENTITY}`);
      expect(request.query.get("cursor")).toBe("0");
      expect(header(request, "if-none-match")).toBe('"tree-1"');
      sendJson(
        response,
        200,
        {
          mode: "live",
          identity: IDENTITY,
          epoch: 243,
          tick: 93_225_925,
          count: 1,
          nextCursor: null,
          nodes: [
            {
              selfTick: 93_225_900,
              selfIndex: 0,
              parentTick: 0,
              parentIndex: 4_294_967_295,
              score: 4_200,
              shift: 1,
              childCount: 0,
              anchorTick: 93_225_800,
              depth: 1,
              nonce: "a".repeat(64),
            },
          ],
        },
        { ETag: '"tree-2"' },
      );
    });
    const provider = client(mock.baseUrl);

    const tree = await provider.tree(IDENTITY, { cursor: 0, etag: '"tree-1"' });

    expect(tree.notModified).toBe(false);
    if (tree.notModified) {
      throw new Error("expected a tree body");
    }
    expect(tree.data.nodes?.[0]?.shift).toBe(1);
    expect(tree.etag).toBe('"tree-2"');
  });

  it("returns the service status fixture through a typed read", async () => {
    const status: ServiceStatus = {
      mode: "live",
      epoch: 243,
      tick: 93_225_925,
      nodesConfigured: 3,
      nodesHealthy: 3,
    };
    const mock = await server((_request, response) => {
      sendJson(response, 200, status);
    });
    const provider = client(mock.baseUrl);

    await expect(provider.status()).resolves.toEqual(status);
  });
});

it("uses the provided fetch implementation", async () => {
  const contextFixture = loadFixture<AntContext>("context");
  let called = 0;
  const provider = createProviderClient({
    baseUrl: "http://provider.invalid",
    token: TOKEN,
    fetch: async () => {
      called += 1;
      return new Response(JSON.stringify(contextFixture), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const result = await provider.context();
  expect(result.notModified).toBe(false);
  expect(called).toBe(1);
});

it("rejects an empty token and invalid base URL", () => {
  expect(() => createProviderClient({ baseUrl: "http://provider.invalid", token: " " })).toThrow(
    "token",
  );
  expect(() => createProviderClient({ baseUrl: "not a url", token: TOKEN })).toThrow("base URL");
});
