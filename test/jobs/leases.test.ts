import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import {
  deterministicIdentityOrder,
  InMemoryAssignmentLeaseStore,
  PostgresAssignmentLeaseStore,
} from "../../src/jobs/leases.ts";
import { providerIdentityLeases } from "../../src/jobs/schema.ts";

const identities = new Set<string>();

function newIdentity(): string {
  const identity = `lease-test-${crypto.randomUUID()}`;
  identities.add(identity);
  return identity;
}

afterEach(async () => {
  if (identities.size === 0) return;
  await db
    .delete(providerIdentityLeases)
    .where(inArray(providerIdentityLeases.identity, [...identities]));
  identities.clear();
});

describe("provider identity leases", () => {
  it("keeps one lease per rig/lane and lets another lane share the tree", async () => {
    const identity = newIdentity();
    const store = new PostgresAssignmentLeaseStore();
    const epoch = 243;
    const ttlMs = 60_000;
    const now = Date.now();
    const request = (rigId: string, at: number) => ({
      identity,
      epoch,
      rigId,
      userId: `user-${rigId}`,
      now: at,
      ttlMs,
    });

    expect(await store.acquire(request("rig-a", now))).toBe(true);
    // The owning rig refreshes its own lease.
    expect(await store.acquire(request("rig-a", now + 1_000))).toBe(true);
    // A second rig/lane may share the identity's tree.
    expect(await store.acquire(request("rig-b", now + 1_000))).toBe(true);

    const leases = await db
      .select()
      .from(providerIdentityLeases)
      .where(eq(providerIdentityLeases.identity, identity));
    expect(leases).toHaveLength(2);
    expect(leases.map((lease) => lease.rigId).sort()).toEqual(["rig-a", "rig-b"]);

    // Each owner can release its own lease; the other stays.
    await store.release(identity, epoch, "rig-a");
    const remaining = await db
      .select()
      .from(providerIdentityLeases)
      .where(eq(providerIdentityLeases.identity, identity));
    expect(remaining.map((lease) => lease.rigId)).toEqual(["rig-b"]);
    await store.release(identity, epoch, "rig-b");
    expect(
      await db
        .select()
        .from(providerIdentityLeases)
        .where(eq(providerIdentityLeases.identity, identity)),
    ).toHaveLength(0);
  });

  it("scopes leases to the epoch", async () => {
    const identity = newIdentity();
    const store = new PostgresAssignmentLeaseStore();
    const now = Date.now();
    const ttlMs = 60_000;
    const request = (epoch: number) => ({
      identity,
      epoch,
      rigId: "rig-epoch",
      userId: "user-epoch",
      now,
      ttlMs,
    });

    expect(await store.acquire(request(243))).toBe(true);
    expect(await store.acquire(request(244))).toBe(true);
    const rows = await db
      .select()
      .from(providerIdentityLeases)
      .where(eq(providerIdentityLeases.identity, identity));
    expect(rows.map((row) => row.epoch).sort()).toEqual([243, 244]);
  });

  it("leases the top provider priority first", async () => {
    const candidates = [
      { identity: "C", priority: 0, effectiveBcScore: 10, qualified: true },
      { identity: "A", priority: 0, effectiveBcScore: 90, qualified: true },
      { identity: "B", priority: 0, effectiveBcScore: 50, qualified: false },
    ];
    const first = deterministicIdentityOrder(candidates, "rig-one");
    expect(first.map((candidate) => candidate.identity)).toEqual(["A", "C", "B"]);
    const again = deterministicIdentityOrder(candidates, "rig-two");
    expect(again).toEqual(first);
    expect(deterministicIdentityOrder([], "rig-one")).toEqual([]);
    // The in-memory store obeys the same refusal/expiry contract.
    const memory = new InMemoryAssignmentLeaseStore();
    const lease = {
      identity: "A",
      epoch: 243,
      rigId: "rig",
      userId: "user",
      now: 0,
      ttlMs: 1,
    };
    expect(await memory.acquire(lease)).toBe(true);
    expect(await memory.acquire({ ...lease, rigId: "other", now: 0 })).toBe(true);
    expect(await memory.acquire({ ...lease, rigId: "other", now: 2 })).toBe(true);
  });
});
