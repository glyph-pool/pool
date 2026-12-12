import { count, eq, gt, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { app } from "../src/app.ts";
import { reconcileAdminUserIds } from "../src/auth/admin.ts";
import { configurationStatus, env } from "../src/config.ts";
import { closeDatabase, db } from "../src/db/client.ts";
import { miners, session as sessionTable, user } from "../src/db/schema.ts";
import { getMiningRuntimeStatus } from "../src/runtime/status.ts";

const BASE_URL = "http://localhost:4000";
const PASSWORD = "glyph-pool-test-password";
const usedUsernames = new Set<string>();
let adminUsername: string;

function makeUsername(): string {
  const username = `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  usedUsernames.add(username);
  return username;
}

async function signUp(username: string): Promise<Response> {
  return await app.request(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `${username}@id.glyph-pool.invalid`,
      name: username,
      password: PASSWORD,
      username,
      displayUsername: username,
    }),
  });
}

async function signIn(username: string): Promise<Response> {
  return await app.request(`${BASE_URL}/api/auth/sign-in/username`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
}

function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .filter((cookie): cookie is string => Boolean(cookie))
    .join("; ");
}

async function createUserWithSession(username = makeUsername()): Promise<string> {
  expect((await signUp(username)).status).toBe(200);
  const response = await signIn(username);
  expect(response.status).toBe(200);
  return cookieHeader(response);
}

beforeAll(async () => {
  adminUsername = makeUsername();
  expect((await signUp(adminUsername)).status).toBe(200);
  const rows = await db.select({ id: user.id }).from(user).where(eq(user.username, adminUsername));
  const account = rows[0];
  if (!account) {
    throw new Error("admin test user was not created");
  }
  expect(await reconcileAdminUserIds([account.id])).toBe(1);
});

afterAll(async () => {
  await db.delete(user).where(inArray(user.username, [...usedUsernames]));
  await closeDatabase();
});

describe("overview authentication", () => {
  it("requires a session for the user overview", async () => {
    const response = await app.request(`${BASE_URL}/v1/me/overview`);

    expect(response.status).toBe(401);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe("auth_required");
  });

  it("requires a session for the admin overview", async () => {
    const response = await app.request(`${BASE_URL}/v1/admin/overview`);

    expect(response.status).toBe(401);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe("auth_required");
  });

  it("rejects a non-admin session with 403", async () => {
    const username = makeUsername();
    const cookie = await createUserWithSession(username);

    const response = await app.request(`${BASE_URL}/v1/admin/overview`, {
      headers: { Cookie: cookie },
    });

    expect(response.status).toBe(403);
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe("forbidden");
    expect(JSON.stringify(body)).not.toContain(username);
  });
});

describe("user overview", () => {
  it("returns the account, linked miner profile and real counts", async () => {
    const username = makeUsername();
    const cookie = await createUserWithSession(username);
    const rows = await db.select().from(user).where(eq(user.username, username));
    const account = rows[0];
    if (!account) {
      throw new Error("user was not created");
    }

    const minerRows = await db
      .insert(miners)
      .values({ userId: account.id, displayName: "rig-one" })
      .returning();
    const miner = minerRows[0];
    if (!miner) {
      throw new Error("miner profile was not created");
    }

    const response = await app.request(`${BASE_URL}/v1/me/overview`, {
      headers: { Cookie: cookie },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as {
      user: Record<string, unknown>;
      miner: Record<string, unknown>;
      miners: number;
      session: { expiresAt: string };
      pool: { status: string; version: string; environment: string };
    };

    expect(body.user).toMatchObject({
      id: account.id,
      username,
      displayUsername: username,
      role: "user",
    });
    expect(typeof body.user.createdAt).toBe("string");
    expect(body.user).not.toHaveProperty("email");
    expect(body.user).not.toHaveProperty("banned");

    expect(body.miner).toEqual({
      displayName: "rig-one",
      createdAt: miner.createdAt.toISOString(),
    });
    expect(body.miners).toBe(1);
    expect(typeof body.session.expiresAt).toBe("string");
    expect(new Date(body.session.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(body.pool).toEqual({
      status: "ok",
      version: packageJson.version,
      environment: env.NODE_ENV,
    });
    expect(body).not.toHaveProperty("hashrate");
    expect(body).not.toHaveProperty("shares");
    expect(body).not.toHaveProperty("credit");
  });

  it("returns a null miner profile and a zero count for an unlinked account", async () => {
    const username = makeUsername();
    const cookie = await createUserWithSession(username);

    const response = await app.request(`${BASE_URL}/v1/me/overview`, {
      headers: { Cookie: cookie },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { miner: unknown; miners: number };
    expect(body.miner).toBeNull();
    expect(body.miners).toBe(0);
  });
});

describe("admin bootstrap", () => {
  it("does not promote by username", async () => {
    const username = makeUsername();
    expect((await signUp(username)).status).toBe(200);

    const rows = await db.select().from(user).where(eq(user.username, username));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.role).toBe("user");
  });

  it("promotes an existing matching immutable ID idempotently", async () => {
    const username = makeUsername();
    expect((await signUp(username)).status).toBe(200);
    const rows = await db.select({ id: user.id }).from(user).where(eq(user.username, username));
    const account = rows[0];
    if (!account) {
      throw new Error("user was not created");
    }

    await db.update(user).set({ role: "user" }).where(eq(user.id, account.id));
    expect(await reconcileAdminUserIds([account.id])).toBe(1);

    const promoted = await db.select().from(user).where(eq(user.id, account.id));
    expect(promoted[0]?.role).toBe("admin");
    expect(await reconcileAdminUserIds([account.id])).toBe(0);
  });
});

describe("admin overview", () => {
  it("returns real counts, configuration flags and recent users without secrets", async () => {
    const bootstrapRows = await db
      .select({ role: user.role })
      .from(user)
      .where(eq(user.username, adminUsername));
    expect(bootstrapRows[0]?.role).toBe("admin");
    const adminSession = await signIn(adminUsername);
    expect(adminSession.status).toBe(200);

    const newestUsername = makeUsername();
    expect((await signUp(newestUsername)).status).toBe(200);

    const now = new Date();
    const [totalRows, adminRows, bannedRows, activeSessionRows, minerRows] = await Promise.all([
      db.select({ value: count() }).from(user),
      db.select({ value: count() }).from(user).where(eq(user.role, "admin")),
      db.select({ value: count() }).from(user).where(eq(user.banned, true)),
      db.select({ value: count() }).from(sessionTable).where(gt(sessionTable.expiresAt, now)),
      db.select({ value: count() }).from(miners),
    ]);

    const response = await app.request(`${BASE_URL}/v1/admin/overview`, {
      headers: { Cookie: cookieHeader(adminSession) },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as {
      users: { total: number; admins: number; banned: number };
      sessions: { active: number };
      miners: { profiles: number };
      system: Record<string, unknown>;
      recentUsers: Array<Record<string, unknown>>;
    };

    expect(body.users).toEqual({
      total: totalRows[0]?.value ?? 0,
      admins: adminRows[0]?.value ?? 0,
      banned: bannedRows[0]?.value ?? 0,
    });
    expect(body.sessions.active).toBe(activeSessionRows[0]?.value ?? 0);
    expect(body.miners.profiles).toBe(minerRows[0]?.value ?? 0);
    expect(body.system).toEqual({
      environment: env.NODE_ENV,
      version: packageJson.version,
      uptimeSeconds: expect.any(Number),
      ...configurationStatus,
      mining: getMiningRuntimeStatus(),
    });
    for (const value of Object.values(configurationStatus)) {
      expect(typeof value).toBe("boolean");
    }

    expect(body.recentUsers.length).toBeGreaterThan(0);
    expect(body.recentUsers.length).toBeLessThanOrEqual(10);
    expect(body.recentUsers.some((entry) => entry.username === newestUsername)).toBe(true);
    for (const entry of body.recentUsers) {
      expect(Object.keys(entry).sort()).toEqual(["banned", "createdAt", "role", "username"]);
      expect(typeof entry.banned).toBe("boolean");
      expect(typeof entry.createdAt).toBe("string");
      expect(typeof entry.role).toBe("string");
      expect(typeof entry.username).toBe("string");
    }

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(env.BETTER_AUTH_SECRET);
    expect(serialized).not.toContain(env.DATABASE_URL);
    if (env.PROVIDER_API_TOKEN) {
      expect(serialized).not.toContain(env.PROVIDER_API_TOKEN);
    }
    if (env.PROVIDER_BASE_URL) {
      expect(serialized).not.toContain(env.PROVIDER_BASE_URL);
    }
    expect(serialized).not.toContain("provider_api_token");
  });
});

describe("admin mining overview", () => {
  it("requires a session", async () => {
    const response = await app.request(`${BASE_URL}/v1/admin/mining/overview`);
    expect(response.status).toBe(401);
    expect(((await response.json()) as { code: string }).code).toBe("auth_required");
  });

  it("rejects a non-admin session with 403", async () => {
    const cookie = await createUserWithSession();
    const response = await app.request(`${BASE_URL}/v1/admin/mining/overview`, {
      headers: { Cookie: cookie },
    });

    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe("forbidden");
  });

  it("rejects a malformed epoch query", async () => {
    const cookie = cookieHeader(await signIn(adminUsername));
    for (const value of ["-1", "abc", "1.5", "1000000001"]) {
      const response = await app.request(`${BASE_URL}/v1/admin/mining/overview?epoch=${value}`, {
        headers: { Cookie: cookie },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { code: string };
      expect(body.code).toBe("validation_failed");
    }
  });

  it("returns the shape the operations workspace parses", async () => {
    const cookie = cookieHeader(await signIn(adminUsername));
    const response = await app.request(`${BASE_URL}/v1/admin/mining/overview`, {
      headers: { Cookie: cookie },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as {
      epoch: number;
      identities: Array<Record<string, unknown>>;
      candidates: Array<Record<string, unknown>>;
      progress: Record<string, number>;
      scores: Record<string, unknown>;
      records: Record<string, number>;
      recordsPerHour: number;
      generatedAt: string;
    };

    expect(Object.keys(body).sort()).toEqual([
      "candidates",
      "epoch",
      "generatedAt",
      "identities",
      "progress",
      "records",
      "recordsPerHour",
      "scores",
    ]);
    expect(Number.isInteger(body.epoch)).toBe(true);
    expect(body.epoch).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(body.identities)).toBe(true);
    expect(Array.isArray(body.candidates)).toBe(true);
    expect(Object.keys(body.progress).sort()).toEqual([
      "accepted",
      "blocked",
      "jobs",
      "pending",
      "qualifiedIdentities",
      "rejected",
      "shares",
    ]);
    for (const value of Object.values(body.progress)) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(Object.keys(body.scores).sort()).toEqual(["average", "max", "min"]);
    expect(Number.isNaN(Date.parse(body.generatedAt))).toBe(false);

    expect(Object.keys(body.records).sort()).toEqual([
      "acceptedLastHour",
      "onchain",
      "poolAccepted",
      "providerAccepted",
      "recordCandidates",
      "records",
      "recordsLastHour",
    ]);
    for (const value of Object.values(body.records)) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(body.recordsPerHour).toBe(body.records.recordsLastHour);
    for (const identity of body.identities) {
      for (const key of [
        "bestShift",
        "bestError",
        "bestTick",
        "recordGap",
        "eligible",
        "policyArm",
      ]) {
        expect(identity).toHaveProperty(key);
      }
      expect(identity.bestError === null || typeof identity.bestError === "string").toBe(true);
      expect(identity.bestShift === null || Number.isInteger(identity.bestShift)).toBe(true);
      expect(identity.bestTick === null || Number.isInteger(identity.bestTick)).toBe(true);
      expect(identity.recordGap === null || Number.isInteger(identity.recordGap)).toBe(true);
      expect(identity.eligible === null || typeof identity.eligible === "boolean").toBe(true);
      expect(identity.policyArm === null || typeof identity.policyArm === "string").toBe(true);
    }
    for (const candidate of body.candidates) {
      expect(typeof candidate.recordCandidate).toBe("boolean");
      expect(candidate.onchainTick === null || Number.isInteger(candidate.onchainTick)).toBe(true);
      expect(candidate.onchainIndex === null || Number.isInteger(candidate.onchainIndex)).toBe(
        true,
      );
    }
  });
});
