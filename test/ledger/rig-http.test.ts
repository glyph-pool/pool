import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { app } from "../../src/app.ts";
import { closeDatabase, db } from "../../src/db/client.ts";
import { user } from "../../src/db/schema.ts";
import { rigRateLimits, rigs } from "../../src/rigs/schema.ts";
import { createRig } from "../../src/rigs/service.ts";
import {
  BASE_URL,
  cleanupUsers,
  cookieHeader,
  createUserWithSession,
  signIn,
  type TestSession,
} from "../rigs/support.ts";
import { cleanupLedgerData, seedShare, uniqueEpochBase } from "./support.ts";

const userIds: string[] = [];
const epochs: number[] = [];
const rigIds: string[] = [];

async function request(
  path: string,
  token: string | null,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return await app.request(`${BASE_URL}${path}`, { ...init, headers });
}

async function createUser(role: "user" | "admin" = "user"): Promise<TestSession> {
  const session = await createUserWithSession();
  userIds.push(session.userId);
  if (role === "admin") {
    await db.update(user).set({ role: "admin" }).where(eq(user.id, session.userId));
    const refreshed = await signIn(session.username);
    if (refreshed.status !== 200) throw new Error(`admin sign-in failed: ${refreshed.status}`);
    session.cookie = cookieHeader(refreshed);
  }
  return session;
}

async function issueRig(userId: string): Promise<{ rigId: string; token: string }> {
  const issued = await createRig(userId, "payouts-test");
  rigIds.push(issued.rig.id);
  return { rigId: issued.rig.id, token: issued.token };
}

/** Seed one final credit, a distributed settlement, and a paid payout for `miner`. */
async function seedLedgerHistory(miner: TestSession, admin: TestSession): Promise<void> {
  const workEpoch = uniqueEpochBase();
  const revenueEpoch = workEpoch + 1;
  epochs.push(workEpoch);
  const identity = `rig-http-${workEpoch}`;

  const mode = await request("/v1/admin/accounting/modes", null, {
    method: "PUT",
    headers: { Cookie: admin.cookie },
    body: JSON.stringify({ subjectType: "user", subjectId: miner.userId, mode: "solo" }),
  });
  expect(mode.status).toBe(200);
  const binding = await request(`/v1/admin/accounting/identities/${identity}/binding`, null, {
    method: "PUT",
    headers: { Cookie: admin.cookie },
    body: JSON.stringify({ userId: miner.userId }),
  });
  expect(binding.status).toBe(200);

  const share = await seedShare({
    userId: miner.userId,
    identity,
    epoch: workEpoch,
    score: 1000n,
    shift: 1,
  });
  const credits = await request("/v1/admin/accounting/credits", null, {
    method: "POST",
    headers: { Cookie: admin.cookie },
    body: JSON.stringify({
      workEpoch,
      evidence: "epoch_close",
      evidenceRef: `rig-http-recon-${workEpoch}`,
      shares: [{ shareId: share.shareId, shift: 1 }],
    }),
  });
  expect(credits.status).toBe(201);

  const settlement = await request("/v1/admin/accounting/settlements", null, {
    method: "POST",
    headers: { Cookie: admin.cookie },
    body: JSON.stringify({
      revenueEpoch,
      workEpoch,
      scope: "identity",
      identity,
      amount: "1000",
      source: "provider-statement",
      reference: `rig-http-stmt-${workEpoch}`,
      feeBps: 100,
    }),
  });
  expect(settlement.status).toBe(201);
  const distributed = await request(
    `/v1/admin/accounting/epochs/${revenueEpoch}/distribute`,
    null,
    {
      method: "POST",
      headers: { Cookie: admin.cookie },
      body: JSON.stringify({}),
    },
  );
  expect(distributed.status).toBe(200);

  const destination = await request("/v1/me/payout-destination", null, {
    method: "PUT",
    headers: { Cookie: miner.cookie },
    body: JSON.stringify({ address: "D".repeat(60) }),
  });
  expect(destination.status).toBe(200);
  const verified = await request(`/v1/admin/payout-destinations/${miner.userId}/verify`, null, {
    method: "POST",
    headers: { Cookie: admin.cookie },
    body: JSON.stringify({}),
  });
  expect(verified.status).toBe(200);
  const requested = await request("/v1/me/payouts", null, {
    method: "POST",
    headers: { Cookie: miner.cookie, "Idempotency-Key": `rig-http-${workEpoch}` },
    body: JSON.stringify({ amount: "500" }),
  });
  expect(requested.status).toBe(201);
  const body = (await requested.json()) as { payout: { id: string } };
  const approved = await request(`/v1/admin/payouts/${body.payout.id}/approve`, null, {
    method: "POST",
    headers: { Cookie: admin.cookie },
    body: JSON.stringify({}),
  });
  expect(approved.status).toBe(200);
  const paidAfterApproval = await request(`/v1/admin/payouts/${body.payout.id}/paid`, null, {
    method: "POST",
    headers: { Cookie: admin.cookie },
    body: JSON.stringify({ txReference: `tx-rig-http-${workEpoch}` }),
  });
  expect(paidAfterApproval.status).toBe(200);
}

afterAll(async () => {
  const rateLimitKeys = rigIds.map((id) => `ledger:rig:${id}`);
  if (rateLimitKeys.length > 0) {
    await db.delete(rigRateLimits).where(inArray(rigRateLimits.key, rateLimitKeys));
  }
  await cleanupLedgerData({ userIds, epochs });
  await cleanupUsers();
  await closeDatabase();
});

describe("rig-scoped ledger reads", () => {
  it("rejects missing, unknown, revoked, banned, and cookie-only credentials", async () => {
    const session = await createUser();
    const rig = await issueRig(session.userId);

    const missing = await request("/v1/rig/ledger/balance", null);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("Content-Type")).toBe("application/problem+json");
    expect(missing.headers.get("Cache-Control")).toBe("no-store");
    expect(missing.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect(await missing.json()).toMatchObject({ code: "auth_required" });

    const unknown = await request("/v1/rig/ledger/balance", `gpr_${"A".repeat(43)}`);
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toMatchObject({ code: "auth_required" });

    const cookieOnly = await app.request(`${BASE_URL}/v1/rig/ledger/balance`, {
      headers: { Cookie: session.cookie },
    });
    expect(cookieOnly.status).toBe(401);

    await db.update(rigs).set({ revokedAt: new Date() }).where(eq(rigs.id, rig.rigId));
    const revoked = await request("/v1/rig/ledger/balance", rig.token);
    expect(revoked.status).toBe(401);

    const second = await issueRig(session.userId);
    await db.update(user).set({ banned: true }).where(eq(user.id, session.userId));
    const banned = await request("/v1/rig/ledger/balance", second.token);
    expect(banned.status).toBe(401);
  });

  it("returns the owner's balance, credits, and payout history only", async () => {
    const miner = await createUser();
    const admin = await createUser("admin");
    const other = await createUser();
    const minerRig = await issueRig(miner.userId);
    const otherRig = await issueRig(other.userId);
    await seedLedgerHistory(miner, admin);

    const balance = await request("/v1/rig/ledger/balance", minerRig.token);
    expect(balance.status).toBe(200);
    expect(balance.headers.get("Cache-Control")).toBe("no-store");
    expect(await balance.json()).toEqual({
      currency: "QU",
      available: "490",
      reserved: "0",
      paid: "500",
    });

    const credits = await request(
      `/v1/rig/ledger/credits?epoch=${String(epochs[0])}&limit=10`,
      minerRig.token,
    );
    expect(credits.status).toBe(200);
    const creditBody = (await credits.json()) as {
      summary: { workEpoch: number; weight: string; shares: number };
      credits: Array<{ weight: string; workEpoch: number }>;
    };
    expect(creditBody.summary).toEqual({
      workEpoch: epochs[0],
      shares: 1,
      weight: "15520",
    });
    expect(creditBody.credits).toHaveLength(1);
    expect(creditBody.credits[0]).toMatchObject({ workEpoch: epochs[0], weight: "15520" });

    const payouts = await request("/v1/rig/ledger/payouts", minerRig.token);
    expect(payouts.status).toBe(200);
    const text = await payouts.text();
    const payoutBody = JSON.parse(text) as { payouts: Array<Record<string, unknown>> };
    expect(payoutBody.payouts).toHaveLength(1);
    expect(payoutBody.payouts[0]).toMatchObject({
      amount: "500",
      status: "paid",
      txReference: expect.stringContaining("tx-rig-http-"),
    });
    expect(text).not.toContain("D".repeat(60));
    expect(text).not.toContain("address");
    expect(text).not.toContain("userId");
    expect(text).not.toContain(miner.userId);

    const otherBalance = await request("/v1/rig/ledger/balance", otherRig.token);
    expect(await otherBalance.json()).toMatchObject({ available: "0", reserved: "0", paid: "0" });
    const otherCredits = await request("/v1/rig/ledger/credits", otherRig.token);
    expect(await otherCredits.json()).toEqual({ summary: null, credits: [] });
    const otherPayouts = await request("/v1/rig/ledger/payouts", otherRig.token);
    expect(await otherPayouts.json()).toEqual({ payouts: [] });
  });

  it("rate-limits reads per rig without affecting another rig", async () => {
    const session = await createUser();
    const rig = await issueRig(session.userId);
    const other = await issueRig(session.userId);
    const key = `ledger:rig:${rig.rigId}`;
    await db
      .insert(rigRateLimits)
      .values({ key, windowStart: new Date(), count: 120 })
      .onConflictDoUpdate({
        target: rigRateLimits.key,
        set: { windowStart: new Date(), count: 120 },
      });

    const limited = await request("/v1/rig/ledger/balance", rig.token);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).not.toBeNull();
    expect(limited.headers.get("RateLimit-Limit")).toBe("120");
    expect(await limited.json()).toMatchObject({ code: "rate_limited" });

    const allowed = await request("/v1/rig/ledger/balance", other.token);
    expect(allowed.status).toBe(200);
  });
});
