import { count, inArray, isNull, max } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, describe, expect, it } from "vitest";
import { app } from "../../src/app.ts";
import { closeDatabase, db } from "../../src/db/client.ts";
import { miners } from "../../src/db/schema.ts";
import { providerAssignments } from "../../src/jobs/schema.ts";
import { jobs } from "../../src/mining/schema.ts";
import { rigs } from "../../src/rigs/schema.ts";
import { cleanupLedgerData, seedShare } from "../ledger/support.ts";

const BASE_URL = "http://localhost:4000";
const userIds: string[] = [];
const epochs: number[] = [];

afterAll(async () => {
  await db.delete(providerAssignments).where(inArray(providerAssignments.epoch, epochs));
  await cleanupLedgerData({ userIds, epochs });
  await closeDatabase();
});

describe("public stats", () => {
  it("reports the persisted epoch, share counts and registered totals", async () => {
    // Use an epoch above every persisted row so the public "current epoch" is
    // deterministic even when another test file left data behind.
    const current = await db.select({ epoch: max(jobs.epoch) }).from(jobs);
    const epoch = Number(current[0]?.epoch ?? 0) + 1;
    const userId = `public-stats-${uuidv7()}`;
    userIds.push(userId);
    epochs.push(epoch);
    const identity = `PUBLIC${uuidv7().replaceAll("-", "").slice(0, 20)}`;
    await seedShare({
      userId,
      identity,
      epoch,
      score: 5,
      verdictStatus: "accepted",
    });
    await db.insert(providerAssignments).values({
      identity,
      epoch,
      live: true,
      qualified: true,
      shouldMineFor: true,
      node: "frankfurt-1",
      priority: 0,
      effectiveBcScore: 100,
      updatedAt: new Date(),
    });

    const response = await app.request(`${BASE_URL}/v1/public/stats`);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=5, stale-while-revalidate=30",
    );

    const body = (await response.json()) as {
      epoch: number | null;
      jobs: number;
      shares: {
        total: number;
        accepted: number;
        pending: number;
        rejected: number;
        blocked: number;
      };
      qualifiedIdentities: number;
      miners: { profiles: number; rigs: number };
      mining: { mode: string };
      network?: unknown;
      generatedAt: string;
    };

    expect(body.epoch).toBe(epoch);
    expect(body.jobs).toBe(1);
    expect(body.shares).toEqual({ total: 1, accepted: 1, pending: 0, rejected: 0, blocked: 0 });
    expect(body.qualifiedIdentities).toBe(1);
    expect(body.mining.mode).toMatch(/^(active|degraded|stopped)$/);
    expect(Number.isNaN(Date.parse(body.generatedAt))).toBe(false);

    const [profiles, activeRigs] = await Promise.all([
      db.select({ value: count() }).from(miners),
      db.select({ value: count() }).from(rigs).where(isNull(rigs.revokedAt)),
    ]);
    expect(body.miners).toEqual({
      profiles: Number(profiles[0]?.value ?? 0),
      rigs: Number(activeRigs[0]?.value ?? 0),
    });

    // Not persisted in this runtime: never fabricated.
    expect(body).not.toHaveProperty("hashrate");
    expect(body).not.toHaveProperty("workers");
  });
});

describe("openapi document", () => {
  function collectRefs(value: unknown, refs: string[]): void {
    if (Array.isArray(value)) {
      for (const item of value) collectRefs(item, refs);
      return;
    }
    if (typeof value !== "object" || value === null) {
      return;
    }
    for (const [key, nested] of Object.entries(value)) {
      if (key === "$ref" && typeof nested === "string") {
        refs.push(nested);
      } else {
        collectRefs(nested, refs);
      }
    }
  }

  function resolvePointer(document: unknown, pointer: string): unknown {
    return pointer
      .replace(/^#\//, "")
      .split("/")
      .reduce<unknown>((current, segment) => {
        if (typeof current !== "object" || current === null) {
          return undefined;
        }
        return (current as Record<string, unknown>)[segment];
      }, document);
  }

  it("is served as an OpenAPI 3.1 document", async () => {
    const response = await app.request(`${BASE_URL}/openapi.json`);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");

    const document = (await response.json()) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
    };
    expect(document.openapi).toMatch(/^3\./);
    expect(document.paths["/v1/public/stats"]).toHaveProperty("get");
    expect(document.paths["/v1/rig/ledger/balance"]).toHaveProperty("get");
    expect(document.paths["/v1/rig/ledger/credits"]).toHaveProperty("get");
    expect(document.paths["/v1/rig/ledger/payouts"]).toHaveProperty("get");
    expect(document.paths["/v1/tasks/{hash}"]).toHaveProperty("head");
    expect(document.paths["/v1/me/ledger/credits"]).toHaveProperty("get");
    expect(document.paths["/v1/admin/mining/overview"]).toHaveProperty("get");
    expect(document.paths).not.toHaveProperty("/v1/public/leaderboard");
  });

  it("has no dangling component references", async () => {
    const document = (await (await app.request(`${BASE_URL}/openapi.json`)).json()) as unknown;
    const refs: string[] = [];
    collectRefs(document, refs);

    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith("#/"), `external ref ${ref}`).toBe(true);
      expect(resolvePointer(document, ref), ref).toBeDefined();
    }
  });
});
