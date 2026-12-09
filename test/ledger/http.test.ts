import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { app } from "../../src/app.ts";
import { closeDatabase, db } from "../../src/db/client.ts";
import { user } from "../../src/db/schema.ts";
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
const holdsSensitiveValues = (body: string): boolean => {
  const forbidden = [
    process.env.DATABASE_URL ?? "",
    process.env.BETTER_AUTH_SECRET ?? "",
    process.env.PROVIDER_API_TOKEN ?? "",
  ].filter((value) => value.length > 0);
  return forbidden.some((value) => body.includes(value));
};

async function request(
  path: string,
  session: TestSession | null,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (session) headers.set("Cookie", session.cookie);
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
    // The session cookie carries a 60-second user cache; sign in again so the
    // promoted role is present in the freshly issued cookie.
    const refreshed = await signIn(session.username);
    if (refreshed.status !== 200) {
      throw new Error(`admin sign-in failed: ${refreshed.status}`);
    }
    session.cookie = cookieHeader(refreshed);
  }
  return session;
}

afterAll(async () => {
  await cleanupLedgerData({ userIds, epochs });
  await cleanupUsers();
  await closeDatabase();
});

describe("ledger HTTP surface", () => {
  it("requires a session and never leaks configuration secrets", async () => {
    const response = await request("/v1/me/ledger/balance", null);
    expect(response.status).toBe(401);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.text();
    expect(body).toContain("auth_required");
    expect(holdsSensitiveValues(body)).toBe(false);
  });

  it("sets and reads the accounting mode behind the CSRF guard", async () => {
    const session = await createUser();

    const read = await request("/v1/me/accounting-mode", session);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ mode: "pplns" });
    expect(read.headers.get("Cache-Control")).toBe("no-store");

    const crossSite = await request("/v1/me/accounting-mode", session, {
      method: "PUT",
      headers: { Origin: "https://evil.example" },
      body: JSON.stringify({ mode: "solo" }),
    });
    expect(crossSite.status).toBe(403);

    const update = await request("/v1/me/accounting-mode", session, {
      method: "PUT",
      body: JSON.stringify({ mode: "solo" }),
    });
    expect(update.status).toBe(200);

    const after = await request("/v1/me/accounting-mode", session);
    expect(await after.json()).toMatchObject({ mode: "solo" });
  });

  it("validates payout destinations and requires an idempotency key", async () => {
    const session = await createUser();

    const invalid = await request("/v1/me/payout-destination", session, {
      method: "PUT",
      body: JSON.stringify({ address: "not-a-qubic-address" }),
    });
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({ code: "invalid_address" });

    const valid = await request("/v1/me/payout-destination", session, {
      method: "PUT",
      body: JSON.stringify({ address: "C".repeat(60) }),
    });
    expect(valid.status).toBe(200);
    const validBody = (await valid.json()) as {
      destination: { address: string; status: string };
    };
    expect(validBody.destination).toEqual({ address: "C".repeat(60), status: "unverified" });
    expect(Object.keys(validBody.destination).sort()).toEqual(["address", "status"]);

    const noKey = await request("/v1/me/payouts", session, {
      method: "POST",
      body: JSON.stringify({ amount: "10" }),
    });
    expect(noKey.status).toBe(400);
    expect(await noKey.json()).toMatchObject({ code: "idempotency_key_required" });

    const unverified = await request("/v1/me/payouts", session, {
      method: "POST",
      headers: { "Idempotency-Key": "http-unverified-1" },
      body: JSON.stringify({ amount: "10" }),
    });
    expect(unverified.status).toBe(409);
    expect(await unverified.json()).toMatchObject({ code: "destination_unverified" });
  });

  it("forbids non-admins and runs the full settlement/payout flow", async () => {
    const miner = await createUser();
    const admin = await createUser("admin");

    const forbidden = await request("/v1/admin/payouts", miner);
    expect(forbidden.status).toBe(403);

    const workEpoch = uniqueEpochBase();
    const revenueEpoch = workEpoch + 1;
    epochs.push(workEpoch);
    const identity = `http-solo-${workEpoch}`;

    const mode = await request("/v1/admin/accounting/modes", admin, {
      method: "PUT",
      body: JSON.stringify({ subjectType: "user", subjectId: miner.userId, mode: "solo" }),
    });
    expect(mode.status).toBe(200);

    const binding = await request(`/v1/admin/accounting/identities/${identity}/binding`, admin, {
      method: "PUT",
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

    const credits = await request("/v1/admin/accounting/credits", admin, {
      method: "POST",
      body: JSON.stringify({
        workEpoch,
        evidence: "epoch_close",
        evidenceRef: `http-recon-${workEpoch}`,
        shares: [{ shareId: share.shareId, shift: 1 }],
      }),
    });
    expect(credits.status).toBe(201);

    const settlement = await request("/v1/admin/accounting/settlements", admin, {
      method: "POST",
      body: JSON.stringify({
        revenueEpoch,
        workEpoch,
        scope: "identity",
        identity,
        amount: "1000",
        source: "provider-statement",
        reference: `http-stmt-${workEpoch}`,
        feeBps: 100,
      }),
    });
    expect(settlement.status).toBe(201);

    const distributed = await request(
      `/v1/admin/accounting/epochs/${revenueEpoch}/distribute`,
      admin,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(distributed.status).toBe(200);
    const distributedBody = (await distributed.json()) as {
      gross: string;
      fee: string;
      net: string;
      allocations: Array<{ userId: string; net: string }>;
    };
    expect(distributedBody.gross).toBe("1000");
    expect(distributedBody.fee).toBe("10");
    expect(distributedBody.net).toBe("990");
    expect(distributedBody.allocations[0]?.userId).toBe(miner.userId);
    expect(distributedBody.allocations[0]?.net).toBe("990");

    const balance = await request("/v1/me/ledger/balance", miner);
    const balanceBody = (await balance.json()) as { available: string; reserved: string };
    expect(balanceBody).toMatchObject({ available: "990", reserved: "0" });
    expect(holdsSensitiveValues(JSON.stringify(balanceBody))).toBe(false);

    const destination = await request("/v1/me/payout-destination", miner, {
      method: "PUT",
      body: JSON.stringify({ address: "D".repeat(60) }),
    });
    expect(destination.status).toBe(200);
    const verify = await request(`/v1/admin/payout-destinations/${miner.userId}/verify`, admin, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(verify.status).toBe(200);

    const requested = await request("/v1/me/payouts", miner, {
      method: "POST",
      headers: { "Idempotency-Key": "http-wd-1" },
      body: JSON.stringify({ amount: "500" }),
    });
    expect(requested.status).toBe(201);
    const requestedBody = (await requested.json()) as { payout: { id: string; status: string } };
    expect(requestedBody.payout.status).toBe("requested");

    const approved = await request(`/v1/admin/payouts/${requestedBody.payout.id}/approve`, admin, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(approved.status).toBe(200);

    const paid = await request(`/v1/admin/payouts/${requestedBody.payout.id}/paid`, admin, {
      method: "POST",
      body: JSON.stringify({ txReference: "tx-http-0001" }),
    });
    expect(paid.status).toBe(200);
    const paidBody = (await paid.json()) as { payout: { status: string; txReference: string } };
    expect(paidBody.payout).toMatchObject({ status: "paid", txReference: "tx-http-0001" });

    const finalBalance = await request("/v1/me/ledger/balance", miner);
    expect(await finalBalance.json()).toMatchObject({
      available: "490",
      reserved: "0",
      paid: "500",
    });

    const integrity = await request("/v1/admin/accounting/integrity", admin);
    expect(integrity.status).toBe(200);
    expect(await integrity.json()).toMatchObject({ unbalanced: [], duplicateKeys: 0 });
  });
});
