import { inArray } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { app } from "../../src/app.ts";
import { db } from "../../src/db/client.ts";
import { user } from "../../src/db/schema.ts";
import { accountModes, ledgerAuditEvents } from "../../src/ledger/schema.ts";
import { rigRateLimits, rigs } from "../../src/rigs/schema.ts";

export const BASE_URL = "http://localhost:4000";
export const PASSWORD = "glyph-pool-test-password";

const usedUsernames: string[] = [];
const usedUserIds: string[] = [];

export function makeUsername(): string {
  const username = `t_rig_${uuidv7().replaceAll("-", "").slice(0, 16)}`;
  usedUsernames.push(username);
  return username;
}

export async function signUp(username: string): Promise<Response> {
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

export async function signIn(username: string): Promise<Response> {
  return await app.request(`${BASE_URL}/api/auth/sign-in/username`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
}

export function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .filter((cookie): cookie is string => Boolean(cookie))
    .join("; ");
}

export interface TestSession {
  username: string;
  userId: string;
  cookie: string;
}

/** Create an account, sign in, and record it for cleanup. */
export async function createUserWithSession(): Promise<TestSession> {
  const username = makeUsername();
  const signUpResponse = await signUp(username);
  if (signUpResponse.status !== 200) {
    throw new Error(`sign-up failed: ${signUpResponse.status}`);
  }

  const rows = await db
    .select({ id: user.id })
    .from(user)
    .where(inArray(user.username, [username]));
  const userId = rows[0]?.id;
  if (!userId) {
    throw new Error("sign-up did not persist a user");
  }
  usedUserIds.push(userId);

  const response = await signIn(username);
  if (response.status !== 200) {
    throw new Error(`sign-in failed: ${response.status}`);
  }

  return {
    username,
    userId,
    cookie: cookieHeader(response),
  };
}

/** Remove accounts (rigs cascade) and the rate-limit counters they created. */
export async function cleanupUsers(): Promise<void> {
  if (usedUserIds.length > 0) {
    const rigRows = await db
      .select({ id: rigs.id })
      .from(rigs)
      .where(inArray(rigs.userId, usedUserIds));
    const subjectIds = [...usedUserIds, ...rigRows.map((row) => row.id)];
    await db.delete(accountModes).where(inArray(accountModes.subjectId, subjectIds));
    await db.delete(ledgerAuditEvents).where(inArray(ledgerAuditEvents.targetId, subjectIds));
    await db.delete(rigRateLimits).where(
      inArray(
        rigRateLimits.key,
        usedUserIds.flatMap((id) => [`rig:create:${id}`, `rig:rotate:${id}`]),
      ),
    );
  }
  if (usedUsernames.length > 0) {
    await db.delete(user).where(inArray(user.username, usedUsernames));
  }
}
