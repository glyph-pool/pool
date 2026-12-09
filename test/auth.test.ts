import { inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { app } from "../src/app.ts";
import { reconcileAdminUserIds } from "../src/auth/admin.ts";
import { closeDatabase, db } from "../src/db/client.ts";
import { user } from "../src/db/schema.ts";

const BASE_URL = "http://localhost:4000";
const PASSWORD = "glyph-pool-test-password";
const usedUsernames: string[] = [];

function makeUsername(): string {
  const username = `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  usedUsernames.push(username);
  return username;
}

async function signUp(
  username: string,
  email = `${username}@id.glyph-pool.invalid`,
): Promise<Response> {
  return await app.request(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      name: username,
      password: PASSWORD,
      username,
      displayUsername: username,
    }),
  });
}

async function signIn(username: string, password = PASSWORD): Promise<Response> {
  return await app.request(`${BASE_URL}/api/auth/sign-in/username`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
}

function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .filter((cookie): cookie is string => Boolean(cookie))
    .join("; ");
}

afterAll(async () => {
  if (usedUsernames.length > 0) {
    await db.delete(user).where(inArray(user.username, usedUsernames));
  }
  await closeDatabase();
});

describe("health", () => {
  it("reports liveness without checking dependencies", async () => {
    const response = await app.request(`${BASE_URL}/healthz`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(response.headers.get("X-Request-Id")).toBeTruthy();
  });

  it("reports readiness from Postgres and the migration journal", async () => {
    const response = await app.request(`${BASE_URL}/readyz`);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ready: boolean;
      checks: { database: string; migrations: string; redis: string };
    };
    expect(body.ready).toBe(true);
    expect(body.checks.database).toBe("ok");
    expect(body.checks.migrations).toBe("ok");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("reports public status without secrets", async () => {
    const response = await app.request(`${BASE_URL}/v1/public/status`);

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "ok",
      service: "glyph-pool",
      version: expect.any(String),
    });
    expect(typeof body.environment).toBe("string");
    expect(JSON.stringify(body)).not.toContain("postgres://");
    expect(JSON.stringify(body)).not.toContain("secret");
  });
});

describe("CORS and session transport", () => {
  it("does not expose set-auth-token to browser origins", async () => {
    const response = await app.request(`${BASE_URL}/v1/public/status`, {
      headers: { Origin: "http://localhost:3000" },
    });

    expect(response.status).toBe(200);
    const exposed = response.headers.get("access-control-expose-headers") ?? "";
    expect(exposed).not.toContain("set-auth-token");
    expect(exposed).toContain("X-Request-Id");
  });

  it("never issues a session-equivalent bearer to the browser", async () => {
    const username = makeUsername();
    expect((await signUp(username)).status).toBe(200);

    const response = await signIn(username);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-auth-token")).toBeNull();
  });
});

describe("username and password authentication", () => {
  it("registers an account with a server-derived synthetic email", async () => {
    const username = makeUsername();
    const response = await signUp(username);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { user: Record<string, unknown> };
    expect(body.user.username).toBe(username);
    expect(body.user.email).toBe(`${username}@id.glyph-pool.invalid`);
    expect(body.user.role).toBe("user");
    expect(cookieHeader(response)).toContain("better-auth.session_token");

    const rows = await db
      .select()
      .from(user)
      .where(inArray(user.username, [username]));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.emailVerified).toBe(false);
    expect(rows[0]?.banned).toBe(false);
  });

  it("ignores a client-supplied email address", async () => {
    const username = makeUsername();
    const response = await signUp(username, "attacker-controlled@example.com");

    expect(response.status).toBe(200);
    const body = (await response.json()) as { user: { email: string } };
    expect(body.user.email).toBe(`${username}@id.glyph-pool.invalid`);

    const rows = await db
      .select()
      .from(user)
      .where(inArray(user.username, [username]));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.email).toBe(`${username}@id.glyph-pool.invalid`);
  });

  it("signs in with username and resolves the session from the cookie", async () => {
    const username = makeUsername();
    expect((await signUp(username)).status).toBe(200);

    const response = await signIn(username);
    expect(response.status).toBe(200);

    const cookie = cookieHeader(response);
    expect(cookie).toContain("better-auth.session_token");

    const sessionResponse = await app.request(`${BASE_URL}/api/auth/get-session`, {
      headers: { Cookie: cookie },
    });
    expect(sessionResponse.status).toBe(200);
    const sessionBody = (await sessionResponse.json()) as {
      user: { id: string; username: string };
    };
    expect(sessionBody.user.username).toBe(username);

    const meResponse = await app.request(`${BASE_URL}/v1/me`, {
      headers: { Cookie: cookie },
    });
    expect(meResponse.status).toBe(200);
    const meBody = (await meResponse.json()) as { user: { id: string; username: string } };
    expect(meBody.user.id).toBe(sessionBody.user.id);
    expect(meBody.user.username).toBe(username);
    expect(meResponse.headers.get("Cache-Control")).toBe("no-store");
  });

  it("does not allow a username change", async () => {
    const username = makeUsername();
    expect((await signUp(username)).status).toBe(200);
    const signInResponse = await signIn(username);
    expect(signInResponse.status).toBe(200);
    const cookie = cookieHeader(signInResponse);

    const response = await app.request(`${BASE_URL}/api/auth/update-user`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ username: `${username.slice(0, 21)}_r` }),
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { code?: string };
    expect(body.code).toBe("USERNAME_IS_IMMUTABLE");

    const rows = await db
      .select()
      .from(user)
      .where(inArray(user.username, [username]));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.username).toBe(username);
  });

  it("rejects a wrong password", async () => {
    const username = makeUsername();
    expect((await signUp(username)).status).toBe(200);

    const response = await signIn(username, "definitely-not-the-password");
    expect(response.status).toBe(401);
    expect(cookieHeader(response)).not.toContain("better-auth.session_token");
  });

  it("rejects a duplicate username", async () => {
    const username = makeUsername();
    expect((await signUp(username)).status).toBe(200);

    const response = await signUp(username);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { code?: string };
    expect(body.code).toBe("USERNAME_IS_ALREADY_TAKEN");

    const rows = await db
      .select()
      .from(user)
      .where(inArray(user.username, [username]));
    expect(rows).toHaveLength(1);
  });

  it("returns an RFC 9457 problem when a session is missing", async () => {
    const response = await app.request(`${BASE_URL}/v1/me`);

    expect(response.status).toBe(401);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    const body = (await response.json()) as { code: string; status: number; requestId: string };
    expect(body.code).toBe("auth_required");
    expect(body.status).toBe(401);
    expect(body.requestId).toBe(response.headers.get("X-Request-Id"));
  });
});

describe("admin bootstrap", () => {
  it("promotes only the configured immutable user ID", async () => {
    const promotedUsername = makeUsername();
    const otherUsername = makeUsername();
    expect((await signUp(promotedUsername)).status).toBe(200);
    expect((await signUp(otherUsername)).status).toBe(200);

    const [promoted] = await db
      .select({ id: user.id })
      .from(user)
      .where(inArray(user.username, [promotedUsername]));
    if (!promoted) {
      throw new Error("promoted test user was not created");
    }

    expect(await reconcileAdminUserIds([promoted.id])).toBe(1);
    const rows = await db
      .select({ username: user.username, role: user.role })
      .from(user)
      .where(inArray(user.username, [promotedUsername, otherUsername]));
    expect(rows).toEqual(
      expect.arrayContaining([
        { username: promotedUsername, role: "admin" },
        { username: otherUsername, role: "user" },
      ]),
    );

    expect(await reconcileAdminUserIds([promoted.id])).toBe(0);
    expect(await reconcileAdminUserIds([])).toBe(0);

    const afterRemoval = await db
      .select({ role: user.role })
      .from(user)
      .where(inArray(user.username, [promotedUsername]));
    expect(afterRemoval[0]?.role).toBe("admin");
  });
});
