import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { env } from "../config.ts";
import * as schema from "../db/schema.ts";
import {
  createPostgresShareQueue,
  decodeShareTask,
  encodeShareTask,
  type ShareQueueTask,
  ShareQueueTaskError,
  ShareQueueUnavailableError,
} from "./share-queue.ts";

// A dedicated handle: Bun runs test files in one process, and another mining
// test may close the process-wide client while this file is still running.
const client = postgres(env.DATABASE_URL, { max: 4, prepare: false });
const db = drizzle(client, { schema });

/** Every row this file creates carries this marker so cleanup is exclusive. */
const PREFIX = `share-queue-test-${process.pid}-${Date.now()}`;

function task(overrides: Partial<ShareQueueTask> = {}): ShareQueueTask {
  return {
    sessionId: `${PREFIX}-session`,
    userId: `${PREFIX}-user`,
    jobId: `${PREFIX}-job`,
    shareId: `${PREFIX}-share`,
    nonce: "42",
    solution: Buffer.alloc(32, 1).toString("base64"),
    epochMiningSeed: Buffer.alloc(32, 2).toString("base64"),
    shiftLimit: 6,
    receivedAt: 1_700_000_000_000,
    attempts: 0,
    ...overrides,
  };
}

function requireClaim<T>(claim: T | null): T {
  if (claim === null) throw new Error("expected a claimed share");
  return claim;
}

async function cleanup(): Promise<void> {
  await db.execute(sql`delete from share_queue where task like ${`%${PREFIX}%`}`);
}

afterEach(cleanup);
afterAll(async () => {
  await cleanup();
  await client.end({ timeout: 5 });
});

describe("share queue task encoding", () => {
  it("round-trips the compact task", () => {
    const encoded = encodeShareTask(task());
    expect(decodeShareTask(encoded)).toEqual(task());
  });

  it("rejects a malformed entry", () => {
    expect(() => decodeShareTask("not-json")).toThrow(ShareQueueTaskError);
    expect(() => decodeShareTask(JSON.stringify({ userId: "u" }))).toThrow(ShareQueueTaskError);
  });
});

describe("Postgres share queue", () => {
  it("claims one task, increments attempts, and acknowledges it away", async () => {
    const queue = createPostgresShareQueue(db);
    const before = await queue.depth();
    await queue.enqueue(task());

    const claim = await queue.claim();
    expect(claim?.task.shareId).toBe(`${PREFIX}-share`);
    expect(claim?.task.attempts).toBe(1);
    expect(await queue.depth()).toEqual({
      ready: before.ready,
      processing: before.processing + 1,
      delayed: before.delayed,
      dead: before.dead,
    });

    await queue.ack(requireClaim(claim));
    const after = await queue.depth();
    expect(after.ready).toBe(before.ready);
    expect(after.processing).toBe(before.processing);
  });

  it("never returns the same task to two concurrent claims", async () => {
    const queue = createPostgresShareQueue(db);
    const shareIds = Array.from({ length: 6 }, (_, index) => `${PREFIX}-concurrent-${index}`);
    for (const shareId of shareIds) {
      await queue.enqueue(task({ shareId }));
    }

    const claims = await Promise.all(shareIds.map(async () => await queue.claim()));
    const own = claims.filter(
      (claim): claim is NonNullable<typeof claim> =>
        claim?.task.shareId.startsWith(PREFIX) ?? false,
    );
    expect(own).toHaveLength(6);
    const handles = new Set(own.map((claim) => claim.raw));
    expect(handles.size).toBe(6);
    const claimedIds = new Set(own.map((claim) => claim.task.shareId));
    expect(claimedIds.size).toBe(6);
    await Promise.all(own.map(async (claim) => await queue.ack(claim)));
  });

  it("keeps a fresh lease exclusive and reclaims an expired one", async () => {
    const queue = createPostgresShareQueue(db);
    await queue.enqueue(task({ shareId: `${PREFIX}-lease` }));

    const first = await queue.claim();
    expect(first?.task.shareId).toBe(`${PREFIX}-lease`);
    // A live claim is invisible to other workers.
    const blocked = await db.execute<{ id: string }>(sql`
      select id from share_queue
      where task like ${`%${PREFIX}-lease%`}
        and dead_at is null
        and available_at <= now()
        and (claimed_at is null or claimed_at < now() - interval '120 seconds')
      limit 1
    `);
    expect(blocked).toHaveLength(0);

    await db.execute(sql`
      update share_queue
      set claimed_at = now() - interval '10 minutes'
      where task like ${`%${PREFIX}-lease%`}
    `);
    const reclaimed = await queue.claim();
    expect(reclaimed?.task.shareId).toBe(`${PREFIX}-lease`);
    expect(reclaimed?.task.attempts).toBe(2);
    await queue.ack(requireClaim(reclaimed));
  });

  it("retries with backoff and dead-letters at the attempt cap", async () => {
    const queue = createPostgresShareQueue(db, { maxAttempts: 2, retryBaseMs: 60_000 });
    const before = await queue.depth();
    await queue.enqueue(task({ shareId: `${PREFIX}-retry` }));

    const first = await queue.claim();
    expect(await queue.fail(requireClaim(first), new Error("boom"))).toBe("retried");
    const delayed = await queue.depth();
    expect(delayed.delayed).toBe(before.delayed + 1);
    expect(delayed.ready).toBe(before.ready);

    // Skip the backoff so the retry is claimable now.
    await db.execute(sql`
      update share_queue set available_at = now()
      where task like ${`%${PREFIX}-retry%`}
    `);
    const second = await queue.claim();
    expect(second?.task.attempts).toBe(2);
    expect(await queue.fail(requireClaim(second), new Error("boom"))).toBe("dead");
    const after = await queue.depth();
    expect(after.dead).toBe(before.dead + 1);
    expect(after.delayed).toBe(before.delayed);
  });

  it("quarantines a corrupt task instead of retrying it", async () => {
    const queue = createPostgresShareQueue(db);
    const corrupt = `{not json ${PREFIX}-corrupt`;
    await db.execute(
      sql`insert into share_queue (id, task) values (gen_random_uuid(), ${corrupt})`,
    );

    await expect(queue.claim()).rejects.toThrow(ShareQueueTaskError);
    const rows = await db.execute<{ dead: boolean }>(sql`
      select (dead_at is not null) as dead
      from share_queue
      where task = ${corrupt}
    `);
    expect(rows[0]?.dead).toBe(true);
  });

  it("reports ready, processing, delayed and dead depth", async () => {
    const queue = createPostgresShareQueue(db, { retryBaseMs: 60_000 });
    const before = await queue.depth();
    await queue.enqueue(task({ shareId: `${PREFIX}-depth-ready` }));
    expect((await queue.depth()).ready).toBe(before.ready + 1);

    const claim = await queue.claim();
    const processing = await queue.depth();
    expect(processing.processing).toBe(before.processing + 1);

    await queue.fail(requireClaim(claim), new Error("later"));
    const delayed = await queue.depth();
    expect(delayed.delayed).toBe(before.delayed + 1);
    expect(delayed.processing).toBe(before.processing);
  });

  it("fails closed with ShareQueueUnavailableError when the database fails", async () => {
    const broken = {
      execute: async () => {
        throw new Error("connection refused");
      },
    } as unknown as typeof db;
    const queue = createPostgresShareQueue(broken);
    await expect(queue.enqueue(task())).rejects.toBeInstanceOf(ShareQueueUnavailableError);
    await expect(queue.claim()).rejects.toBeInstanceOf(ShareQueueUnavailableError);
    await expect(queue.depth()).rejects.toBeInstanceOf(ShareQueueUnavailableError);
  });
});
