import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import { type Db, db } from "../db/client.ts";

/**
 * Durable share-verification queue.
 *
 * The websocket handler only validates and enqueues a compact task; the CPU
 * scorer runs in a bounded worker pool. Postgres keeps accepted shares across a
 * process restart: a claim marks one row with a lease token, so a crashed
 * worker's task is reclaimable instead of lost. Claiming uses
 * `for update skip locked`, so concurrent workers never take the same row.
 *
 * Any storage failure is surfaced, never swallowed: the gateway fails the share
 * closed with `SCORER_UNAVAILABLE` rather than pretending it was accepted.
 */

export const SHARE_QUEUE_MAX_ATTEMPTS = 5;
/** A claim older than this is reclaimable; the scorer cannot outlive it. */
const DEFAULT_CLAIM_LEASE_MS = 120_000;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 300_000;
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
  claimedScore: z
    .string()
    .regex(/^(?:0|[1-9][0-9]{0,19})$/)
    .optional(),
  claimedShift: z.number().int().min(0).max(168).optional(),
  receivedAt: z.number().int().nonnegative(),
  attempts: z.number().int().min(0).default(0),
});

export type ShareQueueTask = z.infer<typeof taskSchema>;

export interface ClaimedShareTask {
  task: ShareQueueTask;
  /** Opaque queue-owned handle passed straight back to `ack`/`fail`. */
  raw: string;
}

export interface ShareQueueDepth {
  /** Claimable now. */
  ready: number;
  /** Claimed and still inside the lease. */
  processing: number;
  /** Unclaimed but scheduled after a backoff. */
  delayed: number;
  /** Dead-lettered rows awaiting retention. */
  dead: number;
}

export interface ShareQueue {
  enqueue(task: ShareQueueTask): Promise<void>;
  /** Blocks briefly; `null` means the queue is empty, not that it is down. */
  claim(): Promise<ClaimedShareTask | null>;
  ack(claim: ClaimedShareTask): Promise<void>;
  /** Requeues with backoff, or dead-letters at the attempt cap. */
  fail(claim: ClaimedShareTask, error: unknown): Promise<"retried" | "dead">;
  depth(): Promise<ShareQueueDepth>;
  /** Release claims abandoned by a crashed worker; returns the count. */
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

async function runQueueOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ShareQueueUnavailableError) throw error;
    if (error instanceof ShareQueueTaskError) throw error;
    throw new ShareQueueUnavailableError(
      error instanceof Error ? error.message : "share queue operation failed",
    );
  }
}

export interface PostgresShareQueueOptions {
  /** How long a claim is exclusive before another worker may reclaim it. */
  claimLeaseMs?: number;
  maxAttempts?: number;
  /** First retry delay; doubles per attempt up to `retryMaxMs`. */
  retryBaseMs?: number;
  retryMaxMs?: number;
}

interface ClaimRow extends Record<string, unknown> {
  id: string;
  task: string;
  attempts: number;
  claim_token: string;
}

interface DepthRow extends Record<string, unknown> {
  ready: number;
  processing: number;
  delayed: number;
  dead: number;
}

interface DeadRow extends Record<string, unknown> {
  dead: boolean;
}

function parseClaimHandle(raw: string): { id: string; token: string } {
  const separator = raw.indexOf(":");
  if (separator <= 0 || separator === raw.length - 1) {
    throw new ShareQueueTaskError("share queue claim handle is malformed");
  }
  return { id: raw.slice(0, separator), token: raw.slice(separator + 1) };
}

/**
 * Postgres queue. The row is the durable record; `claim_token` guards `ack` and
 * `fail` so a worker whose lease expired can never delete or reschedule a newer
 * worker's claim.
 */
export function createPostgresShareQueue(
  database: Db = db,
  options: PostgresShareQueueOptions = {},
): ShareQueue {
  const claimLeaseMs = Math.max(1, options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS);
  const maxAttempts = Math.max(1, options.maxAttempts ?? SHARE_QUEUE_MAX_ATTEMPTS);
  const retryBaseMs = Math.max(0, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
  const retryMaxMs = Math.max(retryBaseMs, options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
  const lease = claimLeaseMs / 1_000;

  return {
    async enqueue(task) {
      await runQueueOperation(async () => {
        await database.execute(
          sql`insert into share_queue (id, task) values (${uuidv7()}, ${encodeShareTask({ ...task, attempts: 0 })})`,
        );
      });
    },

    async claim() {
      return await runQueueOperation(async () => {
        const token = randomUUID();
        const rows = await database.execute<ClaimRow>(sql`
          with next as (
            select id
            from share_queue
            where dead_at is null
              and available_at <= now()
              and (
                claimed_at is null
                or claimed_at < now() - make_interval(secs => ${lease})
              )
            order by available_at, created_at
            for update skip locked
            limit 1
          )
          update share_queue q
          set claimed_at = now(),
              claim_token = ${token}::uuid,
              attempts = q.attempts + 1
          from next
          where q.id = next.id
          returning q.id, q.task, q.attempts, q.claim_token
        `);
        const row = rows[0];
        if (row === undefined) return null;
        const raw = `${row.id}:${row.claim_token}`;
        try {
          const task = decodeShareTask(row.task);
          // The persisted counter is authoritative; the JSON copy is stale.
          return { task: { ...task, attempts: row.attempts }, raw };
        } catch (error) {
          // A corrupt entry must never be retried forever; quarantine it.
          await database.execute(sql`
            update share_queue
            set dead_at = now(), claimed_at = null, claim_token = null
            where id = ${row.id}::uuid and claim_token = ${row.claim_token}::uuid
          `);
          throw error;
        }
      });
    },

    async ack(claim) {
      const { id, token } = parseClaimHandle(claim.raw);
      await runQueueOperation(async () => {
        await database.execute(sql`
          delete from share_queue
          where id = ${id}::uuid and claim_token = ${token}::uuid
        `);
      });
    },

    async fail(claim) {
      const { id, token } = parseClaimHandle(claim.raw);
      const attempts = claim.task.attempts ?? 1;
      const delayMs = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.max(0, attempts - 1));
      return await runQueueOperation(async () => {
        const rows = await database.execute<DeadRow>(sql`
          update share_queue
          set claimed_at = null,
              claim_token = null,
              dead_at = case when attempts >= ${maxAttempts} then now() else null end,
              available_at = case
                when attempts >= ${maxAttempts} then available_at
                else now() + make_interval(secs => ${delayMs / 1_000})
              end
          where id = ${id}::uuid and claim_token = ${token}::uuid
          returning (dead_at is not null) as dead
        `);
        // A lost lease leaves the row to its current owner; we did not
        // dead-letter it, so report the retried outcome.
        return rows[0]?.dead === true ? ("dead" as const) : ("retried" as const);
      });
    },

    async depth() {
      return await runQueueOperation(async () => {
        const rows = await database.execute<DepthRow>(sql`
          select
            count(*) filter (
              where dead_at is null
                and (claimed_at is null or claimed_at < now() - make_interval(secs => ${lease}))
                and available_at <= now()
            )::int as ready,
            count(*) filter (
              where dead_at is null
                and claimed_at is not null
                and claimed_at >= now() - make_interval(secs => ${lease})
            )::int as processing,
            count(*) filter (
              where dead_at is null
                and (claimed_at is null or claimed_at < now() - make_interval(secs => ${lease}))
                and available_at > now()
            )::int as delayed,
            count(*) filter (where dead_at is not null)::int as dead
          from share_queue
        `);
        const row = rows[0];
        return {
          ready: Number(row?.ready ?? 0),
          processing: Number(row?.processing ?? 0),
          delayed: Number(row?.delayed ?? 0),
          dead: Number(row?.dead ?? 0),
        };
      });
    },

    async recover() {
      return await runQueueOperation(async () => {
        const rows = await database.execute<{ id: string }>(sql`
          update share_queue
          set claimed_at = null, claim_token = null
          where dead_at is null
            and claimed_at is not null
            and claimed_at < now() - make_interval(secs => ${lease})
          returning id
        `);
        return rows.length;
      });
    },

    async close() {
      // The queue borrows the process-wide pool; it must not close it.
    },
  };
}

/** In-memory queue used by gateway/worker tests; production uses Postgres. */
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
      return {
        ready: ready.length,
        processing: processing.size,
        delayed: 0,
        dead: dead.length,
      };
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
