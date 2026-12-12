import Redis from "ioredis";
import { z } from "zod";

/**
 * Durable share-verification queue.
 *
 * The websocket handler only validates and enqueues a compact task; the CPU
 * scorer runs in a bounded worker pool. A Redis list keeps accepted shares
 * across a process restart: `BRPOPLPUSH` moves a task into the processing list
 * atomically, so a crash leaves the task recoverable instead of lost.
 *
 * Any storage failure is surfaced, never swallowed: the gateway fails the share
 * closed with `SCORER_UNAVAILABLE` rather than pretending it was accepted.
 */

export const SHARE_QUEUE_READY_KEY = "glyph:mining:shares:ready";
export const SHARE_QUEUE_PROCESSING_KEY = "glyph:mining:shares:processing";
export const SHARE_QUEUE_DEAD_KEY = "glyph:mining:shares:dead";
export const SHARE_QUEUE_MAX_ATTEMPTS = 5;
/** Longest BRPOPLPUSH wait; short enough for a clean worker shutdown. */
const CLAIM_TIMEOUT_SECONDS = 2;
const MEMORY_CLAIM_WAIT_MS = 100;

/** The queue could not be reached or its operation failed. Fail closed. */
export class ShareQueueUnavailableError extends Error {
  constructor(message = "share queue is unavailable") {
    super(message);
    this.name = "ShareQueueUnavailableError";
  }
}

/** A queued entry is not a valid task; it is dead-lettered, never re-scored. */
export class ShareQueueTaskError extends Error {
  constructor(message = "queued share task is malformed") {
    super(message);
    this.name = "ShareQueueTaskError";
  }
}

const base64 = z.string().min(4);
const taskSchema = z.object({
  sessionId: z.string().min(1),
  userId: z.string().min(1),
  jobId: z.string().min(1),
  shareId: z.string().min(1),
  /** uint64 search-index hint, carried as a decimal string. */
  nonce: z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/),
  /** Full 32-byte Qubic nonce, base64. */
  solution: base64,
  /** 32-byte provider epoch mining seed, base64; absent when unknown. */
  epochMiningSeed: base64.optional(),
  shiftLimit: z.number().int().min(0).max(168).optional(),
  /** Server receipt time; queue latency never makes a timely share late. */
  claimedScore: z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/).optional(),
  claimedShift: z.number().int().min(0).max(168).optional(),
  receivedAt: z.number().int().nonnegative(),
  attempts: z.number().int().min(0).default(0),
});

export type ShareQueueTask = z.infer<typeof taskSchema>;

export interface ClaimedShareTask {
  task: ShareQueueTask;
  /** Exact list entry needed by `LREM`; attempts are part of it. */
  raw: string;
}

export interface ShareQueueDepth {
  ready: number;
  processing: number;
  dead: number;
}

export interface ShareQueue {
  enqueue(task: ShareQueueTask): Promise<void>;
  /** Blocks briefly; `null` means the queue is empty, not that it is down. */
  claim(): Promise<ClaimedShareTask | null>;
  ack(claim: ClaimedShareTask): Promise<void>;
  /** Requeues with an incremented attempt, or dead-letters past the cap. */
  fail(claim: ClaimedShareTask, error: unknown): Promise<"retried" | "dead">;
  depth(): Promise<ShareQueueDepth>;
  /** Recover entries left in the processing list by a crashed worker. */
  recover(): Promise<number>;
  close(): Promise<void>;
}

export function encodeShareTask(task: ShareQueueTask): string {
  return JSON.stringify(task);
}

export function decodeShareTask(raw: string): ShareQueueTask {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ShareQueueTaskError("queued share task is not JSON");
  }
  const result = taskSchema.safeParse(parsed);
  if (!result.success) {
    throw new ShareQueueTaskError("queued share task does not match the schema");
  }
  return result.data;
}

/** Minimal Redis surface used by the production queue; injectable for tests. */
export interface ShareQueueRedisClient {
  lpush(key: string, value: string): Promise<number>;
  brpoplpush(source: string, destination: string, timeout: number): Promise<string | null>;
  rpoplpush(source: string, destination: string): Promise<string | null>;
  lrem(key: string, count: number, value: string): Promise<number>;
  llen(key: string): Promise<number>;
  quit(): Promise<unknown>;
}

export interface RedisShareQueueOptions {
  keys?: { ready: string; processing: string; dead: string };
  maxAttempts?: number;
  ensureCommandConnected?: () => Promise<void>;
  ensureBlockingConnected?: () => Promise<void>;
  closeClients?: () => Promise<void> | void;
}

async function runQueueOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ShareQueueUnavailableError) throw error;
    throw new ShareQueueUnavailableError(
      error instanceof Error ? error.message : "share queue operation failed",
    );
  }
}

/**
 * Redis list queue: `BRPOPLPUSH ready processing` claims, `LREM` acknowledges,
 * and a failed attempt is pushed back with `attempts + 1`. The processing list
 * is the crash journal; `recover` returns entries to the ready list.
 *
 * `command` and `blocking` must be separate connections, because a blocking
 * Redis command holds its connection until it returns.
 */
export function createRedisShareQueue(
  command: ShareQueueRedisClient,
  blocking: ShareQueueRedisClient,
  options: RedisShareQueueOptions = {},
): ShareQueue {
  const keys = options.keys ?? {
    ready: SHARE_QUEUE_READY_KEY,
    processing: SHARE_QUEUE_PROCESSING_KEY,
    dead: SHARE_QUEUE_DEAD_KEY,
  };
  const maxAttempts = options.maxAttempts ?? SHARE_QUEUE_MAX_ATTEMPTS;

  return {
    async enqueue(task) {
      const raw = encodeShareTask({ ...task, attempts: task.attempts ?? 0 });
      await runQueueOperation(async () => {
        await options.ensureCommandConnected?.();
        await command.lpush(keys.ready, raw);
      });
    },

    async claim() {
      let raw: string | null;
      try {
        await options.ensureBlockingConnected?.();
        raw = await blocking.brpoplpush(keys.ready, keys.processing, CLAIM_TIMEOUT_SECONDS);
      } catch (error) {
        throw new ShareQueueUnavailableError(
          error instanceof Error ? error.message : "share queue claim failed",
        );
      }
      if (raw === null) return null;
      try {
        return { task: decodeShareTask(raw), raw };
      } catch (error) {
        // A corrupt entry must never be retried forever; quarantine it.
        await runQueueOperation(async () => {
          await command.lrem(keys.processing, 1, raw as string);
          await command.lpush(keys.dead, raw as string);
        });
        throw error;
      }
    },

    async ack(claim) {
      await runQueueOperation(async () => {
        await options.ensureCommandConnected?.();
        await command.lrem(keys.processing, 1, claim.raw);
      });
    },

    async fail(claim, _error) {
      const attempts = (claim.task.attempts ?? 0) + 1;
      const next = encodeShareTask({ ...claim.task, attempts });
      return await runQueueOperation(async () => {
        await options.ensureCommandConnected?.();
        await command.lrem(keys.processing, 1, claim.raw);
        if (attempts >= maxAttempts) {
          await command.lpush(keys.dead, next);
          return "dead" as const;
        }
        await command.lpush(keys.ready, next);
        return "retried" as const;
      });
    },

    async depth() {
      return await runQueueOperation(async () => {
        await options.ensureCommandConnected?.();
        const [ready, processing, dead] = await Promise.all([
          command.llen(keys.ready),
          command.llen(keys.processing),
          command.llen(keys.dead),
        ]);
        return { ready, processing, dead };
      });
    },

    async recover() {
      return await runQueueOperation(async () => {
        await options.ensureCommandConnected?.();
        let recovered = 0;
        for (;;) {
          const raw = await command.rpoplpush(keys.processing, keys.ready);
          if (raw === null) return recovered;
          recovered += 1;
        }
      });
    },

    async close() {
      await options.closeClients?.();
    },
  };
}

let configuredQueue: ShareQueue | null | undefined;

/**
 * Process-wide queue built from `REDIS_URL`. Without Redis there is no durable
 * place to put an accepted share, so the gateway fails closed; it never falls
 * back to an in-memory accept.
 */
export function createConfiguredShareQueue(url: string | undefined): ShareQueue | null {
  if (!url) return null;
  const clientOptions = {
    lazyConnect: true,
    connectTimeout: 2_000,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
  } as const;
  const command = new Redis(url, clientOptions);
  const blocking = command.duplicate(clientOptions);
  const onError = (error: Error): void => {
    console.error(
      JSON.stringify({
        level: "error",
        event: "share_queue_redis_error",
        error: error.message,
      }),
    );
  };
  command.on("error", onError);
  blocking.on("error", onError);
  const connections = new Map<Redis, Promise<void>>();
  const ensureConnected = async (client: Redis): Promise<void> => {
    if (client.status === "ready") return;
    if (client.status === "wait" || client.status === "end") {
      const pending = connections.get(client) ?? client.connect();
      connections.set(client, pending);
      try {
        await pending;
      } finally {
        connections.delete(client);
      }
      return;
    }
    // `lazyConnect` can leave a second caller observing `connecting`; it must
    // wait for ready rather than issue a command while offline-queue is off.
    await new Promise<void>((resolve, reject) => {
      const ready = () => {
        cleanup();
        resolve();
      };
      const error = (cause: Error) => {
        cleanup();
        reject(cause);
      };
      const cleanup = () => {
        client.off("ready", ready);
        client.off("error", error);
      };
      client.once("ready", ready);
      client.once("error", error);
    });
  };

  return createRedisShareQueue(command, blocking, {
    ensureCommandConnected: () => ensureConnected(command),
    ensureBlockingConnected: () => ensureConnected(blocking),
    closeClients: async () => {
      command.disconnect();
      blocking.disconnect();
    },
  });
}

export function configuredShareQueue(url: string | undefined): ShareQueue | null {
  if (configuredQueue === undefined) {
    configuredQueue = createConfiguredShareQueue(url);
  }
  return configuredQueue;
}

/** In-memory queue used by gateway/worker tests; production always uses Redis. */
export interface MemoryShareQueue extends ShareQueue {
  readonly ready: string[];
  readonly processing: Set<string>;
  readonly dead: string[];
}

export function createMemoryShareQueue(): MemoryShareQueue {
  const ready: string[] = [];
  const processing = new Set<string>();
  const dead: string[] = [];
  let waiter: (() => void) | null = null;

  const wake = (): void => {
    const resolve = waiter;
    waiter = null;
    resolve?.();
  };

  return {
    ready,
    processing,
    dead,
    async enqueue(task) {
      ready.push(encodeShareTask({ ...task, attempts: task.attempts ?? 0 }));
      wake();
    },
    async claim() {
      if (ready.length === 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(() => {
          waiter = null;
          resolve();
        }, MEMORY_CLAIM_WAIT_MS);
        waiter = () => {
          clearTimeout(timer);
          resolve();
        };
        await promise;
      }
      const raw = ready.shift();
      if (raw === undefined) return null;
      processing.add(raw);
      return { task: decodeShareTask(raw), raw };
    },
    async ack(claim) {
      processing.delete(claim.raw);
    },
    async fail(claim, _error) {
      processing.delete(claim.raw);
      const attempts = (claim.task.attempts ?? 0) + 1;
      if (attempts >= SHARE_QUEUE_MAX_ATTEMPTS) {
        dead.push(claim.raw);
        return "dead";
      }
      ready.push(encodeShareTask({ ...claim.task, attempts }));
      wake();
      return "retried";
    },
    async depth() {
      return { ready: ready.length, processing: processing.size, dead: dead.length };
    },
    async recover() {
      const recovered = [...processing];
      processing.clear();
      ready.unshift(...recovered);
      if (recovered.length > 0) wake();
      return recovered.length;
    },
    async close() {},
  };
}
