import { afterEach, describe, expect, it } from "vitest";
import {
  createProviderClient,
  type MetricAttestation,
  ProviderOperationNotAllowed,
} from "../../src/provider/index.ts";
import { IDENTITY, TOKEN } from "./fixtures.ts";
import {
  header,
  jsonBody,
  type MockHandler,
  type MockServer,
  sendEmpty,
  sendJson,
  startMockServer,
} from "./mock-server.ts";

const servers: MockServer[] = [];

async function server(handler: MockHandler): Promise<MockServer> {
  const instance = await startMockServer(handler);
  servers.push(instance);
  return instance;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (instance) => await instance.close()));
});

describe("mutating calls", () => {
  it("posts an attestation body with a deterministic idempotency key", async () => {
    const attestation: MetricAttestation = {
      observation: { tenant: "glyphpool", producer: "glyph-pool", id: "obs-1" },
      kind: "replay",
      verifierVersion: "1.0.0",
      result: "pass",
      evidence: { replayHash: "abc" },
    };
    const mock = await server((request, response) => {
      expect(request.path).toBe("/v1/metrics/attestations");
      expect(jsonBody<MetricAttestation>(request)).toEqual(attestation);
      expect(header(request, "idempotency-key")).toMatch(/^attestation-[0-9a-f]{32}$/);
      sendEmpty(response, 204);
    });
    const provider = createProviderClient({ baseUrl: mock.baseUrl, token: TOKEN });

    const metadata = await provider.postAttestation(attestation);

    expect(metadata.status).toBe(204);
    expect(mock.requests).toHaveLength(1);
  });

  it("posts a rig alert with the operator-supplied idempotency key", async () => {
    const mock = await server((request, response) => {
      expect(request.path).toBe("/v1/rigs/alerts");
      expect(jsonBody(request)).toEqual({
        rig: "farm/rig-1",
        kind: "work_starved",
        state: "raise",
        detail: "no jobs",
      });
      expect(header(request, "idempotency-key")).toBe("alert-key-1");
      sendJson(response, 200, {
        partner: "glyphpool",
        rig: "farm/rig-1",
        kind: "work_starved",
        state: "raise",
        alertKey: "alert-key-1",
      });
    });
    const provider = createProviderClient({ baseUrl: mock.baseUrl, token: TOKEN });

    const alert = await provider.rigAlert(
      { rig: "farm/rig-1", kind: "work_starved", state: "raise", detail: "no jobs" },
      { idempotencyKey: "alert-key-1" },
    );

    expect(alert.alertKey).toBe("alert-key-1");
  });
});

describe("identity mutation guard", () => {
  it("refuses claim and release by default without making a request", async () => {
    const mock = await server((_request, response) => {
      sendJson(response, 200, {});
    });
    const provider = createProviderClient({ baseUrl: mock.baseUrl, token: TOKEN });

    await expect(provider.claimComputors({ count: 1 })).rejects.toBeInstanceOf(
      ProviderOperationNotAllowed,
    );
    await expect(provider.releaseComputors({ ids: [IDENTITY] })).rejects.toBeInstanceOf(
      ProviderOperationNotAllowed,
    );
    expect(mock.requests).toHaveLength(0);
  });

  it("performs claim and release only with the explicit operator flag", async () => {
    const mock = await server((request, response) => {
      if (request.path === "/computors/claim") {
        expect(jsonBody(request)).toEqual({ count: 2, label: "onboarding" });
        expect(header(request, "idempotency-key")).toMatch(/^claim-[0-9a-f]{32}$/);
        sendJson(response, 200, {
          partner: "glyphpool",
          pool: "glyphpool",
          identities: [IDENTITY],
          note: "issued",
        });
        return;
      }
      if (request.path === "/computors/release") {
        expect(jsonBody(request)).toEqual({ ids: [IDENTITY] });
        expect(header(request, "idempotency-key")).toMatch(/^release-[0-9a-f]{32}$/);
        sendJson(response, 200, {
          partner: "glyphpool",
          released: 1,
          workflow: "retire-1",
          note: "queued",
        });
        return;
      }
      sendJson(response, 404, {});
    });
    const provider = createProviderClient({
      baseUrl: mock.baseUrl,
      token: TOKEN,
      allowIdentityMutations: true,
    });

    const claim = await provider.claimComputors({ count: 2, label: "onboarding" });
    expect(claim.identities).toEqual([IDENTITY]);

    const release = await provider.releaseComputors({ ids: [IDENTITY] });
    expect(release.released).toBe(1);
    expect(mock.requests.map((request) => request.path)).toEqual([
      "/computors/claim",
      "/computors/release",
    ]);
  });
});
