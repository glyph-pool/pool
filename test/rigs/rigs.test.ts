import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { app } from "../../src/app.ts";
import { env } from "../../src/config.ts";
import { closeDatabase, db } from "../../src/db/client.ts";
import { user } from "../../src/db/schema.ts";
import { rigTelemetry } from "../../src/jobs/schema.ts";
import { setMode } from "../../src/ledger/service.ts";
import { miningStore } from "../../src/mining/store.ts";
import { authenticateRigToken } from "../../src/rigs/auth.ts";
import { consumeRateLimit } from "../../src/rigs/rate-limit.ts";
import { rigRateLimits, rigs } from "../../src/rigs/schema.ts";
import { BASE_URL, cleanupUsers, createUserWithSession, type TestSession } from "./support.ts";

const RIG_TOKEN_PATTERN = /^gpr_[A-Za-z0-9_-]{43}$/;

const rigSchema = z.object({
  id: z.string(),
  name: z.string(),
  tokenPrefix: z.string(),
  createdAt: z.string(),
  lastSeenAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  rotatedAt: z.string().nullable(),
  mode: z.enum(["solo", "pplns"]).optional(),
});
const createdRigSchema = z.object({ rig: rigSchema, token: z.string() });
const rigListSchema = z.object({ rigs: z.array(rigSchema) });
const problemSchema = z.object({
  code: z.string(),
  errors: z.array(z.object({ path: z.string(), code: z.string() })).optional(),
});

type CreatedRig = z.infer<typeof createdRigSchema>;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function appRequest(path: string, init: RequestInit = {}): Promise<Response> {
  return await app.request(`${BASE_URL}${path}`, init);
}

function authed(session: TestSession, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      Cookie: session.cookie,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  };
}

async function createRig(
  session: TestSession,
  name = "rig-one",
  headers: Record<string, string> = {},
): Promise<{ response: Response; body: CreatedRig }> {
  const response = await appRequest("/v1/rigs", {
    method: "POST",
    headers: {
      Cookie: session.cookie,
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ name }),
  });
  return { response, body: createdRigSchema.parse(await response.json()) };
}

async function problemCode(response: Response): Promise<string> {
  return problemSchema.parse(await response.json()).code;
}

afterAll(async () => {
  await cleanupUsers();
  await closeDatabase();
});

describe("rig authentication surface", () => {
  it("rejects every rig endpoint without a browser session", async () => {
    const id = uuidv7();
    const requests: Array<[string, RequestInit]> = [
      ["/v1/rigs", { method: "POST", body: JSON.stringify({ name: "rig" }) }],
      ["/v1/rigs", { method: "GET" }],
      [`/v1/rigs/${id}`, { method: "PATCH", body: JSON.stringify({ name: "rig" }) }],
      [`/v1/rigs/${id}`, { method: "DELETE" }],
      [`/v1/rigs/${id}/rotate`, { method: "POST" }],
    ];

    for (const [path, init] of requests) {
      const response = await appRequest(path, {
        ...init,
        headers: { "Content-Type": "application/json" },
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("Content-Type")).toBe("application/problem+json");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await problemCode(response)).toBe("auth_required");
    }
  });

  it("does not accept an Authorization header without the session cookie", async () => {
    const response = await appRequest("/v1/rigs", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${"a".repeat(32)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "rig-one" }),
    });

    expect(response.status).toBe(401);
    expect(await problemCode(response)).toBe("auth_required");
  });
});

describe("rig credentials", () => {
  it("returns the plaintext token once and stores only its hash and prefix", async () => {
    const session = await createUserWithSession();
    const { response, body } = await createRig(session, "rig-one");

    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body.token).toMatch(RIG_TOKEN_PATTERN);
    expect(body.rig).toMatchObject({
      name: "rig-one",
      lastSeenAt: null,
      revokedAt: null,
      rotatedAt: null,
    });
    expect(Object.keys(body.rig).sort()).toEqual([
      "createdAt",
      "id",
      "lastSeenAt",
      "name",
      "revokedAt",
      "rotatedAt",
      "tokenPrefix",
    ]);
    expect(body.rig.tokenPrefix).toBe(body.token.slice(0, 12));

    const rows = await db.select().from(rigs).where(eq(rigs.id, body.rig.id));
    const row = rows[0];
    if (!row) {
      throw new Error("rig was not persisted");
    }
    expect(row.tokenHash).toBe(sha256(body.token));
    expect(row.tokenPrefix).toBe(body.token.slice(0, 12));
    expect(row.userId).toBe(session.userId);
    expect(JSON.stringify(row)).not.toContain(body.token);

    const listResponse = await appRequest("/v1/rigs", authed(session));
    expect(listResponse.status).toBe(200);
    expect(listResponse.headers.get("Cache-Control")).toBe("no-store");
    const listBody = rigListSchema.parse(await listResponse.json());
    expect(listBody.rigs).toHaveLength(1);
    expect(listBody.rigs[0]?.id).toBe(body.rig.id);
    expect(JSON.stringify(listBody)).not.toContain(body.token);
    expect(JSON.stringify(listBody)).not.toContain(row.tokenHash);
    expect(listBody.rigs[0]).not.toHaveProperty("token");
    expect(listBody.rigs[0]).not.toHaveProperty("tokenHash");
    expect(listBody.rigs[0]?.mode).toBe("pplns");
  });

  it("lists each rig's effective accounting mode", async () => {
    const session = await createUserWithSession();
    const first = await createRig(session, "mode-first");
    const second = await createRig(session, "mode-second");
    const owner: Parameters<typeof setMode>[1] = { type: "user", id: session.userId };

    await setMode({ subjectType: "user", subjectId: session.userId, mode: "solo" }, owner);
    await setMode({ subjectType: "rig", subjectId: first.body.rig.id, mode: "pplns" }, owner);

    const response = await appRequest("/v1/rigs", authed(session));
    expect(response.status).toBe(200);
    const list = rigListSchema.parse(await response.json()).rigs;
    const byId = new Map(list.map((rig) => [rig.id, rig]));

    expect(byId.get(first.body.rig.id)?.mode).toBe("pplns");
    expect(byId.get(second.body.rig.id)?.mode).toBe("solo");
  });

  it("returns miner telemetry details as a parsed object", async () => {
    const session = await createUserWithSession();
    const { body } = await createRig(session, "telemetry-rig");
    const sampledAt = new Date();

    await miningStore.saveTelemetry({
      rigId: body.rig.id,
      lane: 0,
      epoch: 42,
      sampledAt,
      windowMs: 1_000,
      hashesPerSecond: "123.4",
      devices: [{ id: "cpu", hashesPerSecond: "123.4" }],
      details: {
        algorithm: "bpp9000/1.0.0",
        endpoint: "wss://api.pool.glyphq.org/gpp/v1",
        uptimeSeconds: 3_600,
        attempts: 123_456,
        candidates: 12,
        bestScore: "4100",
        shares: { inflight: 1, queued: 2, stale: 0, duplicates: 0, providerPending: 1 },
        jobDeadline: 1_765_389_600_000,
        phase: "mining",
        poolThreshold: "4350",
        networkThreshold: "3504",
        rttMs: 42.5,
      },
      backend: "cpu",
      threads: 8,
      jobId: "01J0JOB",
      shares: { submitted: 3, accepted: 1, rejected: 1 },
      state: "running",
    });

    const response = await appRequest("/v1/rigs", authed(session));
    expect(response.status).toBe(200);
    const list = (await response.json()) as {
      rigs: Array<{ id: string; telemetry: { details: unknown; sampledAt: string } | null }>;
    };
    const rig = list.rigs.find((row) => row.id === body.rig.id);
    expect(rig?.telemetry?.sampledAt).toBe(sampledAt.toISOString());
    expect(rig?.telemetry?.details).toEqual({
      algorithm: "bpp9000/1.0.0",
      endpoint: "wss://api.pool.glyphq.org/gpp/v1",
      uptimeSeconds: 3_600,
      attempts: 123_456,
      candidates: 12,
      bestScore: "4100",
      shares: { inflight: 1, queued: 2, stale: 0, duplicates: 0, providerPending: 1 },
      jobDeadline: 1_765_389_600_000,
      phase: "mining",
      poolThreshold: "4350",
      networkThreshold: "3504",
      rttMs: 42.5,
    });
  });

  it("returns null details when the stored JSON is malformed", async () => {
    const session = await createUserWithSession();
    const { body } = await createRig(session, "malformed-telemetry");
    await db.insert(rigTelemetry).values({
      rigId: body.rig.id,
      epoch: 42,
      sampledAt: new Date(),
      windowMs: 1_000,
      hashesPerSecond: "1",
      devices: JSON.stringify([]),
      details: "{not json",
      updatedAt: new Date(),
    });

    const response = await appRequest("/v1/rigs", authed(session));
    expect(response.status).toBe(200);
    const list = (await response.json()) as {
      rigs: Array<{ id: string; telemetry: { details: unknown } | null }>;
    };
    const rig = list.rigs.find((row) => row.id === body.rig.id);
    expect(rig?.telemetry?.details).toBeNull();
  });

  it("renames an owned rig without leaking the credential", async () => {
    const session = await createUserWithSession();
    const { body } = await createRig(session, "before");

    const response = await appRequest(
      `/v1/rigs/${body.rig.id}`,
      authed(session, { method: "PATCH", body: JSON.stringify({ name: "after" }) }),
    );

    expect(response.status).toBe(200);
    const payload = z.object({ rig: rigSchema }).parse(await response.json());
    expect(payload.rig.name).toBe("after");
    expect(JSON.stringify(payload)).not.toContain(body.token);
  });

  it("validates the rig name", async () => {
    const session = await createUserWithSession();

    for (const name of ["", "   ", "x".repeat(65)]) {
      const response = await appRequest(
        "/v1/rigs",
        authed(session, { method: "POST", body: JSON.stringify({ name }) }),
      );
      expect(response.status).toBe(422);
      const problem = problemSchema.parse(await response.json());
      expect(problem.code).toBe("validation_failed");
      expect(problem.errors?.[0]?.path).toBe("name");
    }

    const malformed = await appRequest("/v1/rigs", authed(session, { method: "POST", body: "{" }));
    expect(malformed.status).toBe(422);
    expect(await problemCode(malformed)).toBe("validation_failed");
  });

  it("returns 404 for malformed and unknown rig identifiers", async () => {
    const session = await createUserWithSession();

    for (const id of ["not-a-uuid", uuidv7()]) {
      const response = await appRequest(
        `/v1/rigs/${id}`,
        authed(session, { method: "PATCH", body: JSON.stringify({ name: "nope" }) }),
      );
      expect(response.status).toBe(404);
      expect(await problemCode(response)).toBe("not_found");
    }
  });
});

describe("miner token verification", () => {
  it("authenticates a valid token and records last activity", async () => {
    const session = await createUserWithSession();
    const { body } = await createRig(session);

    const identity = await authenticateRigToken(body.token);
    expect(identity).toEqual({ rigId: body.rig.id, userId: session.userId });

    const rows = await db.select().from(rigs).where(eq(rigs.id, body.rig.id));
    expect(rows[0]?.lastSeenAt).toBeInstanceOf(Date);
  });

  it("rejects a rig whose owner is banned", async () => {
    const session = await createUserWithSession();
    const { body } = await createRig(session);

    await db.update(user).set({ banned: true }).where(eq(user.id, session.userId));

    expect(await authenticateRigToken(body.token)).toBeNull();
  });

  it("rejects malformed, unknown, revoked, and rotated tokens", async () => {
    const session = await createUserWithSession();
    const { body } = await createRig(session);

    expect(await authenticateRigToken("")).toBeNull();
    expect(await authenticateRigToken("gpr_not-a-real-token")).toBeNull();
    expect(await authenticateRigToken(`gpr_${"A".repeat(43)}`)).toBeNull();

    const rotateResponse = await appRequest(
      `/v1/rigs/${body.rig.id}/rotate`,
      authed(session, { method: "POST" }),
    );
    expect(rotateResponse.status).toBe(200);
    const rotated = createdRigSchema.parse(await rotateResponse.json());
    expect(rotated.token).toMatch(RIG_TOKEN_PATTERN);
    expect(rotated.token).not.toBe(body.token);
    expect(JSON.stringify(rotated)).not.toContain(body.token);

    expect(await authenticateRigToken(body.token)).toBeNull();
    expect(await authenticateRigToken(rotated.token)).toEqual({
      rigId: body.rig.id,
      userId: session.userId,
    });

    const rows = await db.select().from(rigs).where(eq(rigs.id, body.rig.id));
    expect(rows[0]?.tokenHash).toBe(sha256(rotated.token));
    expect(rows[0]?.tokenPrefix).toBe(rotated.token.slice(0, 12));
    expect(rows[0]?.rotatedAt).toBeInstanceOf(Date);

    const revokeResponse = await appRequest(
      `/v1/rigs/${body.rig.id}`,
      authed(session, { method: "DELETE" }),
    );
    expect(revokeResponse.status).toBe(204);
    expect(revokeResponse.headers.get("Cache-Control")).toBe("no-store");

    expect(await authenticateRigToken(rotated.token)).toBeNull();

    const again = await appRequest(
      `/v1/rigs/${body.rig.id}`,
      authed(session, { method: "DELETE" }),
    );
    expect(again.status).toBe(409);
    expect(await problemCode(again)).toBe("rig_revoked");

    const renameRevoked = await appRequest(
      `/v1/rigs/${body.rig.id}`,
      authed(session, { method: "PATCH", body: JSON.stringify({ name: "nope" }) }),
    );
    expect(renameRevoked.status).toBe(409);

    const rotateRevoked = await appRequest(
      `/v1/rigs/${body.rig.id}/rotate`,
      authed(session, { method: "POST" }),
    );
    expect(rotateRevoked.status).toBe(409);
  });
});

describe("ownership isolation", () => {
  it("never exposes or mutates another user's rig", async () => {
    const owner = await createUserWithSession();
    const intruder = await createUserWithSession();
    const { body } = await createRig(owner, "owner-rig");

    const intruderList = await appRequest("/v1/rigs", authed(intruder));
    expect(intruderList.status).toBe(200);
    expect(rigListSchema.parse(await intruderList.json())).toEqual({ rigs: [] });

    const attempts: Array<[string, RequestInit]> = [
      [`/v1/rigs/${body.rig.id}`, { method: "PATCH", body: JSON.stringify({ name: "stolen" }) }],
      [`/v1/rigs/${body.rig.id}`, { method: "DELETE" }],
      [`/v1/rigs/${body.rig.id}/rotate`, { method: "POST" }],
    ];
    for (const [path, init] of attempts) {
      const response = await appRequest(path, authed(intruder, init));
      expect(response.status).toBe(404);
    }

    const ownerList = await appRequest("/v1/rigs", authed(owner));
    const list = rigListSchema.parse(await ownerList.json());
    expect(list.rigs).toHaveLength(1);
    expect(list.rigs[0]?.name).toBe("owner-rig");
    expect(list.rigs[0]?.revokedAt).toBeNull();
    expect(await authenticateRigToken(body.token)).toEqual({
      rigId: body.rig.id,
      userId: owner.userId,
    });
  });
});

describe("CSRF and origin checks", () => {
  it("rejects cross-origin, cross-site, and untrusted-referer mutations", async () => {
    const session = await createUserWithSession();
    const payload = JSON.stringify({ name: "csrf-rig" });

    const crossOrigin = await appRequest(
      "/v1/rigs",
      authed(session, {
        method: "POST",
        headers: { Origin: "https://evil.example" },
        body: payload,
      }),
    );
    expect(crossOrigin.status).toBe(403);
    expect(await problemCode(crossOrigin)).toBe("forbidden");

    const crossSite = await appRequest(
      "/v1/rigs",
      authed(session, {
        method: "POST",
        headers: { "Sec-Fetch-Site": "cross-site" },
        body: payload,
      }),
    );
    expect(crossSite.status).toBe(403);

    const badReferer = await appRequest(
      "/v1/rigs",
      authed(session, {
        method: "POST",
        headers: { Referer: "https://evil.example/form" },
        body: payload,
      }),
    );
    expect(badReferer.status).toBe(403);

    const list = await appRequest("/v1/rigs", authed(session));
    expect(rigListSchema.parse(await list.json())).toEqual({ rigs: [] });
  });

  it("accepts a same-origin browser mutation", async () => {
    const session = await createUserWithSession();
    const { response } = await createRig(session, "same-origin", {
      Origin: env.WEB_ORIGIN,
    });
    expect(response.status).toBe(201);
  });
});

describe("rate limits", () => {
  it("enforces the durable create limit per user", async () => {
    const session = await createUserWithSession();

    for (let index = 0; index < 10; index += 1) {
      const { response } = await createRig(session, `rig-${index}`);
      expect(response.status).toBe(201);
    }

    const limited = await appRequest(
      "/v1/rigs",
      authed(session, { method: "POST", body: JSON.stringify({ name: "one-too-many" }) }),
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(limited.headers.get("RateLimit-Remaining")).toBe("0");
    expect(await problemCode(limited)).toBe("rate_limited");
  });

  it("enforces the durable rotate limit per user", async () => {
    const session = await createUserWithSession();
    const created = await createRig(session);

    for (let index = 0; index < 20; index += 1) {
      const response = await appRequest(
        `/v1/rigs/${created.body.rig.id}/rotate`,
        authed(session, { method: "POST" }),
      );
      expect(response.status).toBe(200);
    }

    const limited = await appRequest(
      `/v1/rigs/${created.body.rig.id}/rotate`,
      authed(session, { method: "POST" }),
    );
    expect(limited.status).toBe(429);
    expect(await problemCode(limited)).toBe("rate_limited");
  });

  it("resets an expired fixed window instead of counting forever", async () => {
    const key = `test:rig-rate:${uuidv7()}`;
    try {
      const first = await consumeRateLimit(key, { limit: 2, windowSeconds: 60 });
      const second = await consumeRateLimit(key, { limit: 2, windowSeconds: 60 });
      const third = await consumeRateLimit(key, { limit: 2, windowSeconds: 60 });

      expect(first.allowed).toBe(true);
      expect(second.allowed).toBe(true);
      expect(second.remaining).toBe(0);
      expect(third.allowed).toBe(false);
      expect(third.retryAfterSeconds).toBeGreaterThan(0);

      // Simulate an expired window without waiting a minute.
      await db.execute(
        sql`UPDATE rig_rate_limits SET window_start = now() - interval '2 hours' WHERE key = ${key}`,
      );
      const reset = await consumeRateLimit(key, { limit: 2, windowSeconds: 60 });
      expect(reset.allowed).toBe(true);
      expect(reset.remaining).toBe(1);
    } finally {
      await db.delete(rigRateLimits).where(eq(rigRateLimits.key, key));
    }
  });
});
