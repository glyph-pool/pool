import { describe, expect, it } from "vitest";
import {
  createRedisShareQueue,
  decodeShareTask,
  encodeShareTask,
  SHARE_QUEUE_MAX_ATTEMPTS,
  type ShareQueueRedisClient,
  type ShareQueueTask,
  ShareQueueTaskError,
  ShareQueueUnavailableError,
} from "./share-queue.ts";

const READY = "test:ready";
const PROCESSING = "test:processing";
const DEAD = "test:dead";

function task(overrides: Partial<ShareQueueTask> = {}): ShareQueueTask {
  return {
    sessionId: "session-1",
    userId: "user-1",
    jobId: "job-1",
    shareId: "share-1",
    nonce: "42",
    solution: Buffer.alloc(32, 1).toString("base64"),
    epochMiningSeed: Buffer.alloc(32, 2).toString("base64"),
    shiftLimit: 6,
    receivedAt: 1_700_000_000_000,
    attempts: 0,
    ...overrides,
  };
}

interface FakeRedis extends ShareQueueRedisClient {
  lists: Map<string, string[]>;
}

function fakeRedis(): FakeRedis {
  const lists = new Map<string, string[]>([
    [READY, []],
    [PROCESSING, []],
    [DEAD, []],
  ]);
  const list = (key: string): string[] => {
    const entry = lists.get(key);
    if (entry === undefined) throw new Error(`unknown list ${key}`);
    return entry;
  };
  return {
    lists,
    async lpush(key, value) {
      list(key).unshift(value);
      return list(key).length;
    },
    async brpoplpush(source, destination, _timeout) {
      const value = list(source).pop();
      if (value === undefined) return null;
      list(destination).unshift(value);
      return value;
    },
    async rpoplpush(source, destination) {
      const value = list(source).pop();
      if (value === undefined) return null;
      list(destination).unshift(value);
      return value;
    },
    async lrem(key, _count, value) {
      const entry = list(key);
      const index = entry.indexOf(value);
      if (index === -1) return 0;
      entry.splice(index, 1);
      return 1;
    },
    async llen(key) {
      return list(key).length;
    },
    async quit() {
      return "OK";
    },
  };
}

function queue(redis: FakeRedis, maxAttempts = SHARE_QUEUE_MAX_ATTEMPTS) {
  return createRedisShareQueue(redis, redis, {
    maxAttempts,
    keys: { ready: READY, processing: PROCESSING, dead: DEAD },
  });
}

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

describe("Redis share queue", () => {
  it("atomically claims into the processing list and acknowledges", async () => {
    const redis = fakeRedis();
    const shareQueue = queue(redis);
    await shareQueue.enqueue(task());

    const claim = await shareQueue.claim();
    expect(claim?.task.shareId).toBe("share-1");
    expect(redis.lists.get(READY)).toHaveLength(0);
    expect(redis.lists.get(PROCESSING)).toHaveLength(1);
    expect(await shareQueue.depth()).toEqual({ ready: 0, processing: 1, dead: 0 });

    await shareQueue.ack(claim as NonNullable<typeof claim>);
    expect(redis.lists.get(PROCESSING)).toHaveLength(0);
    expect(await shareQueue.depth()).toEqual({ ready: 0, processing: 0, dead: 0 });
  });

  it("retries with an incremented attempt and dead-letters at the cap", async () => {
    const redis = fakeRedis();
    const shareQueue = queue(redis, 2);
    await shareQueue.enqueue(task());

    const first = await shareQueue.claim();
    expect(await shareQueue.fail(first as NonNullable<typeof first>, new Error("boom"))).toBe(
      "retried",
    );
    const retried = await shareQueue.claim();
    expect(retried?.task.attempts).toBe(1);
    expect(await shareQueue.fail(retried as NonNullable<typeof retried>, new Error("boom"))).toBe(
      "dead",
    );
    expect(redis.lists.get(DEAD)).toHaveLength(1);
    expect(redis.lists.get(READY)).toHaveLength(0);
  });

  it("quarantines a corrupt entry instead of retrying it", async () => {
    const redis = fakeRedis();
    const shareQueue = queue(redis);
    redis.lists.get(READY)?.push("{not json");
    await expect(shareQueue.claim()).rejects.toThrow(ShareQueueTaskError);
    expect(redis.lists.get(DEAD)).toHaveLength(1);
    expect(redis.lists.get(PROCESSING)).toHaveLength(0);
  });

  it("recovers entries left in the processing list", async () => {
    const redis = fakeRedis();
    const shareQueue = queue(redis);
    redis.lists.get(PROCESSING)?.push(encodeShareTask(task()));
    expect(await shareQueue.recover()).toBe(1);
    expect(redis.lists.get(READY)).toHaveLength(1);
  });

  it("fails closed when Redis is unavailable", async () => {
    const broken: ShareQueueRedisClient = {
      async lpush() {
        throw new Error("connection refused");
      },
      async brpoplpush() {
        throw new Error("connection refused");
      },
      async rpoplpush() {
        throw new Error("connection refused");
      },
      async lrem() {
        throw new Error("connection refused");
      },
      async llen() {
        throw new Error("connection refused");
      },
      async quit() {
        return "OK";
      },
    };
    const shareQueue = createRedisShareQueue(broken, broken);
    await expect(shareQueue.enqueue(task())).rejects.toBeInstanceOf(ShareQueueUnavailableError);
    await expect(shareQueue.claim()).rejects.toBeInstanceOf(ShareQueueUnavailableError);
  });
});
