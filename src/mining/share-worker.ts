import type { GppErrorCode } from "../protocol/errors.ts";
import { bytesToHex, sha256, sha256Hex } from "./hash.ts";
import { evaluateShareRating, isRootParent, MAX_SHIFT } from "./job.ts";
import type { ClaimedShareTask, ShareQueue, ShareQueueTask } from "./share-queue.ts";
import type { MiningStore, RecordShareVerdict, StoredShare } from "./store.ts";
import { ScorerUnavailableError, ShareInvalidError, type ShareScorer } from "./types.ts";

/**
 * Share-verification worker.
 *
 * The websocket gateway never scores a share; it validates and enqueues. This
 * worker claims a task, reloads the job from durable storage (so ownership and
 * deadline are re-checked), scores through the injected `ShareScorer`, applies
 * the same floor/shift gate as before, records the verdict through the existing
 * store path, and pushes the verdict to the live session when it is still
 * connected. A disconnected session gets the verdict on resume replay.
 */

export interface ShareVerdictSink {
  /** Delivers the newest verdict per stage, honouring two-stage negotiation. */
  deliverShareVerdict(
    sessionId: string,
    userId: string,
    share: StoredShare,
    duplicate: boolean,
  ): boolean;
  /** A share that lost a race (same job+solution) gets a synthetic stale verdict. */
  deliverShareRejection(
    sessionId: string,
    userId: string,
    shareId: string,
    reasonCode: string,
  ): void;
  /** Terminal worker failure (for example a scorer outage) for a live session. */
  deliverShareError(
    sessionId: string,
    userId: string,
    code: GppErrorCode,
    message: string,
    retryAfterMs?: number,
  ): void;
}

export type ShareWorkerStore = Pick<
  MiningStore,
  "getJob" | "findShareByClientId" | "findShareBySolution" | "recordShare"
>;

export interface ShareQueueWorkerStats {
  ready: number;
  processing: number;
  dead: number;
  claimed: number;
  completed: number;
  retried: number;
  deadLettered: number;
  errors: number;
}

export interface ShareQueueWorkerOptions {
  queue: ShareQueue;
  store: ShareWorkerStore;
  scorer: ShareScorer;
  sink: ShareVerdictSink;
  concurrency?: number;
  shareDeadlineGraceMs?: number;
  retryDelayMs?: number;
  /** Idle wait after an empty claim; keeps Postgres from being polled in a spin. */
  pollIntervalMs?: number;
  /** Move entries orphaned in the processing list back to ready at startup. */
  reclaimOnStart?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (event: string, fields: Record<string, unknown>) => void;
  logError?: (event: string, fields: Record<string, unknown>) => void;
}

export interface ShareQueueWorker {
  start(): void;
  stop(): void;
  /** Process at most one claim; deterministic hook for tests. */
  runOnce(): Promise<boolean>;
  stats(): ShareQueueWorkerStats;
}

const DEFAULT_CONCURRENCY = 8;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEPTH_REFRESH_MS = 5_000;
const MAX_QUEUE_BACKOFF_MS = 1_000;

function defaultLog(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

function defaultLogError(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "error", event, ...fields }));
}

function boundedConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CONCURRENCY;
  return Math.min(64, Math.max(1, Math.round(value)));
}

function decodeBytes(value: string, label: string, length: number): Uint8Array {
  const bytes = new Uint8Array(Buffer.from(value, "base64"));
  if (bytes.byteLength !== length) {
    throw new ShareQueueTaskError(`${label} must be ${length} bytes`);
  }
  return bytes;
}

class ShareQueueTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShareQueueTaskError";
  }
}

function parseNonce(value: string): bigint {
  if (!/^(?:0|[1-9][0-9]{0,19})$/.test(value)) {
    throw new ShareQueueTaskError("share task nonce is not a uint64 decimal");
  }
  return BigInt(value);
}

/** Scorer contract: an unsigned error count, never a float, string, or negative. */
function requireScore(value: unknown, label: string): bigint {
  if (typeof value !== "bigint") {
    throw new ShareInvalidError(`scorer returned a non-integer ${label}`);
  }
  if (value < 0n) {
    throw new ShareInvalidError(`scorer returned a negative ${label}`);
  }
  return value;
}

function uniqueViolationConstraint(error: unknown): string | null {
  if (error === null || typeof error !== "object") return null;
  if (!("code" in error) || error.code !== "23505") return null;
  if ("constraint_name" in error && typeof error.constraint_name === "string") {
    return error.constraint_name;
  }
  return "";
}

/** Durable cancellation reason to the GPP/1 verdict reason code. */
function cancelReasonCode(reason: string | null): string {
  if (reason === "expired") return "DEADLINE_PASSED";
  if (reason === "draining" || reason === null) return "JOB_CANCELLED";
  return "JOB_STALE";
}

function sameShareContent(
  stored: StoredShare,
  task: ShareQueueTask,
  nonce: bigint,
  solutionHash: string,
): boolean {
  return (
    stored.jobId === task.jobId &&
    stored.nonce === nonce &&
    bytesToHex(stored.solutionHash) === solutionHash
  );
}

export function createShareQueueWorker(options: ShareQueueWorkerOptions): ShareQueueWorker {
  const { queue, store, scorer, sink } = options;
  const concurrency = boundedConcurrency(options.concurrency);
  const graceMs =
    options.shareDeadlineGraceMs !== undefined && Number.isFinite(options.shareDeadlineGraceMs)
      ? Math.max(0, Math.round(options.shareDeadlineGraceMs))
      : 2_000;
  const retryDelayMs =
    options.retryDelayMs !== undefined && Number.isFinite(options.retryDelayMs)
      ? Math.max(0, Math.round(options.retryDelayMs))
      : DEFAULT_RETRY_DELAY_MS;
  const pollIntervalMs =
    options.pollIntervalMs !== undefined && Number.isFinite(options.pollIntervalMs)
      ? Math.max(0, Math.round(options.pollIntervalMs))
      : DEFAULT_POLL_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const log = options.log ?? defaultLog;
  const logError = options.logError ?? defaultLogError;

  let stopped = true;
  let started = false;
  let loops: Promise<void>[] = [];
  let lastDepthAt = Number.NEGATIVE_INFINITY;
  let depth = { ready: 0, processing: 0, delayed: 0, dead: 0 };
  const counters = {
    claimed: 0,
    completed: 0,
    retried: 0,
    deadLettered: 0,
    errors: 0,
  };

  async function refreshDepth(force = false): Promise<void> {
    if (!force && now() - lastDepthAt < DEPTH_REFRESH_MS) return;
    lastDepthAt = now();
    try {
      depth = await queue.depth();
    } catch (error) {
      counters.errors += 1;
      logError("share_queue_depth_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function recordVerdict(
    task: ShareQueueTask,
    shareId: string,
    nonce: bigint,
    solution: Uint8Array,
    verdict: RecordShareVerdict,
  ): Promise<"recorded" | "duplicate" | "solution_conflict"> {
    try {
      const share = await store.recordShare({
        userId: task.userId,
        jobId: task.jobId,
        clientShareId: shareId,
        nonce,
        solution,
        receivedAt: new Date(task.receivedAt),
        verdict,
      });
      sink.deliverShareVerdict(task.sessionId, task.userId, share, false);
      return "recorded";
    } catch (error) {
      const constraint = uniqueViolationConstraint(error);
      if (constraint === "shares_job_solution_unique") {
        sink.deliverShareRejection(task.sessionId, task.userId, shareId, "SHARE_DUPLICATE");
        return "solution_conflict";
      }
      if (constraint !== null) {
        const existing = await store.findShareByClientId(task.userId, shareId);
        if (existing) {
          sink.deliverShareVerdict(task.sessionId, task.userId, existing, true);
          return "duplicate";
        }
      }
      throw error;
    }
  }

  async function processTask(task: ShareQueueTask): Promise<void> {
    const nonce = parseNonce(task.nonce);
    const solution = decodeBytes(task.solution, "share solution", 32);
    const solutionHash = sha256Hex(solution);
    const epochMiningSeed =
      task.epochMiningSeed === undefined
        ? undefined
        : decodeBytes(task.epochMiningSeed, "epoch mining seed", 32);
    const shiftLimit =
      task.shiftLimit !== undefined &&
      Number.isInteger(task.shiftLimit) &&
      task.shiftLimit >= 0 &&
      task.shiftLimit <= MAX_SHIFT
        ? task.shiftLimit
        : undefined;

    // A retransmitted task may arrive after the first attempt was recorded but
    // before its acknowledgement; replay instead of re-scoring.
    const existing = await store.findShareByClientId(task.userId, task.shareId);
    if (existing) {
      if (!sameShareContent(existing, task, nonce, solutionHash)) {
        logError("share_queue_task_conflict", {
          shareId: task.shareId,
          userId: task.userId,
        });
        return;
      }
      sink.deliverShareVerdict(task.sessionId, task.userId, existing, true);
      return;
    }

    // Reload the job by owner+id: the task carries no job bytes, and ownership
    // is re-proven here even when the original session has disconnected.
    const storedJob = await store.getJob(task.userId, task.jobId, task.receivedAt);
    if (!storedJob) {
      sink.deliverShareRejection(task.sessionId, task.userId, task.shareId, "JOB_STALE");
      return;
    }
    const job = storedJob.job;
    if (storedJob.cancelledAt !== null) {
      // A job cancelled after this share arrived was still live at receipt;
      // only the deadline (which is allowed a grace window) can make it stale.
      const cancelledAfterReceipt = storedJob.cancelledAt.getTime() > task.receivedAt;
      const lateForDeadline =
        storedJob.cancelReason === "expired" && task.receivedAt > job.deadline + graceMs;
      if (!cancelledAfterReceipt || lateForDeadline) {
        await recordVerdict(task, task.shareId, nonce, solution, {
          status: "stale",
          final: true,
          reasonCode: cancelReasonCode(storedJob.cancelReason),
        });
        return;
      }
    }
    if (storedJob.supersededAt !== null) {
      const graceUntil = storedJob.graceUntil?.getTime() ?? null;
      if (graceUntil === null || task.receivedAt > graceUntil) {
        await recordVerdict(task, task.shareId, nonce, solution, {
          status: "stale",
          final: true,
          reasonCode: "JOB_STALE",
        });
        return;
      }
    }
    if (task.receivedAt > job.deadline + graceMs) {
      await recordVerdict(task, task.shareId, nonce, solution, {
        status: "stale",
        final: true,
        reasonCode: "DEADLINE_PASSED",
      });
      return;
    }

    // Dedup is on the full solution bytes; the uint64 nonce is only a
    // search-index hint and may collide between distinct solutions.
    const solutionOwner = await store.findShareBySolution(job.jobId, sha256(solution));
    if (solutionOwner && solutionOwner.clientShareId !== task.shareId) {
      sink.deliverShareRejection(task.sessionId, task.userId, task.shareId, "SHARE_DUPLICATE");
      return;
    }

    // Defense in depth: the gateway already filters, but a queued task may be
    // replayed after a policy change. Do not spend a scorer walk on a child
    // that cannot beat its parent.
    if (
      !isRootParent(job.parent) &&
      task.claimedScore !== undefined &&
      task.claimedShift !== undefined
    ) {
      const claimed = BigInt(task.claimedScore);
      if (task.claimedShift <= job.parent.shift && claimed >= job.parent.score) {
        await recordVerdict(task, task.shareId, nonce, solution, {
          status: "rejected",
          final: true,
          reasonCode: "PARENT_NOT_BEATEN",
          score: claimed,
          shift: task.claimedShift,
        });
        return;
      }
    }

    let score: bigint;
    let shift: number | undefined;
    let parentRating: { score: bigint; shift: number } | undefined;
    try {
      const result = await scorer.scoreShare({
        job,
        nonce,
        solution,
        ...(epochMiningSeed === undefined ? {} : { epochMiningSeed }),
        ...(shiftLimit === undefined ? {} : { shiftLimit }),
      });
      if (result.shift !== undefined && (!Number.isInteger(result.shift) || result.shift < 0)) {
        throw new ShareInvalidError("scorer returned a malformed shift");
      }
      score = requireScore(result.score, "score");
      shift = result.shift;
      if (result.parent !== undefined) {
        if (typeof result.parent !== "object" || result.parent === null) {
          throw new ShareInvalidError("scorer returned a malformed parent rating");
        }
        const parentScore = requireScore(result.parent.score, "parent score");
        if (!Number.isInteger(result.parent.shift) || result.parent.shift < 0) {
          throw new ShareInvalidError("scorer returned a malformed parent shift");
        }
        parentRating = { score: parentScore, shift: result.parent.shift };
      }
    } catch (error) {
      if (error instanceof ScorerUnavailableError) throw error;
      if (error instanceof ShareInvalidError) {
        log("share_invalid", { shareId: task.shareId, reason: error.message });
        await recordVerdict(task, task.shareId, nonce, solution, {
          status: "rejected",
          final: true,
          reasonCode: "SHARE_INVALID",
        });
        return;
      }
      throw error;
    }

    // Local depth gate. A shift-only result above the frame-0 threshold is
    // valid; a non-root child must strictly beat its parent re-rated on this
    // task data. Missing scorer inputs are a scorer failure, not a verdict.
    if (shift === undefined) {
      throw new ScorerUnavailableError("scorer did not report a shift");
    }
    const evaluation = evaluateShareRating({
      score,
      shift,
      shiftLimit,
      threshold: job.thresholds.pool,
      parent: parentRating,
      parentIsRoot: isRootParent(job.parent),
      jobParentShift: job.parent.shift,
    });
    if (!evaluation.ok) {
      if (
        evaluation.reason === "SHIFT_UNAVAILABLE" ||
        evaluation.reason === "PARENT_RATING_UNAVAILABLE"
      ) {
        throw new ScorerUnavailableError(
          `scorer cannot prove depth acceptance (${evaluation.reason})`,
        );
      }
      await recordVerdict(task, task.shareId, nonce, solution, {
        status: "rejected",
        final: true,
        reasonCode: evaluation.reason,
        score,
        shift,
        ...(parentRating === undefined ? {} : { parentScore: parentRating.score }),
        ...(parentRating === undefined ? {} : { parentShift: parentRating.shift }),
      });
      return;
    }

    // Pool-stage acceptance stays pending so the provider submission worker
    // remains the single source of the final two-stage verdict.
    await recordVerdict(task, task.shareId, nonce, solution, {
      status: "accepted",
      final: false,
      score,
      shift,
      ...(parentRating === undefined ? {} : { parentScore: parentRating.score }),
      ...(parentRating === undefined ? {} : { parentShift: parentRating.shift }),
    });
  }

  async function handleClaim(claim: ClaimedShareTask): Promise<void> {
    counters.claimed += 1;
    try {
      await processTask(claim.task);
      await queue.ack(claim);
      counters.completed += 1;
    } catch (error) {
      counters.errors += 1;
      const message = error instanceof Error ? error.message : String(error);
      logError("share_queue_worker_error", {
        shareId: claim.task.shareId,
        userId: claim.task.userId,
        attempts: claim.task.attempts ?? 0,
        error: message,
      });
      if (retryDelayMs > 0) await sleep(retryDelayMs);
      try {
        const outcome = await queue.fail(claim, error);
        if (outcome === "dead") {
          counters.deadLettered += 1;
          logError("share_queue_dead_letter", {
            shareId: claim.task.shareId,
            userId: claim.task.userId,
            attempts: claim.task.attempts ?? 0,
            error: message,
          });
          // A scorer outage is retryable from the miner's point of view; tell a
          // connected session instead of leaving the share unverdictable.
          if (error instanceof ScorerUnavailableError) {
            sink.deliverShareError(
              claim.task.sessionId,
              claim.task.userId,
              "SCORER_UNAVAILABLE",
              "scorer is unavailable; the share was not recorded",
              1_000,
            );
          }
        } else {
          counters.retried += 1;
        }
      } catch (failError) {
        logError("share_queue_fail_failed", {
          shareId: claim.task.shareId,
          error: failError instanceof Error ? failError.message : String(failError),
        });
      }
    }
    await refreshDepth();
  }

  async function loop(): Promise<void> {
    while (!stopped) {
      let claim: ClaimedShareTask | null;
      try {
        claim = await queue.claim();
      } catch (error) {
        counters.errors += 1;
        logError("share_queue_claim_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        await sleep(MAX_QUEUE_BACKOFF_MS);
        continue;
      }
      if (claim === null) {
        await refreshDepth();
        // Postgres returns instantly when the queue is empty; sleep instead of
        // spinning the claim statement from every worker.
        await sleep(pollIntervalMs);
        continue;
      }
      await handleClaim(claim);
    }
  }

  function start(): void {
    if (started) return;
    started = true;
    stopped = false;
    const boot = async (): Promise<void> => {
      if (options.reclaimOnStart !== false) {
        try {
          const recovered = await queue.recover();
          if (recovered > 0) log("share_queue_recovered", { tasks: recovered });
        } catch (error) {
          counters.errors += 1;
          logError("share_queue_recover_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await refreshDepth(true);
      log("share_queue_worker_started", {
        concurrency,
        ready: depth.ready,
        processing: depth.processing,
        dead: depth.dead,
      });
      loops = Array.from({ length: concurrency }, () => loop());
      await Promise.all(loops);
    };
    void boot();
  }

  function stop(): void {
    started = false;
    stopped = true;
  }

  async function runOnce(): Promise<boolean> {
    let claim: ClaimedShareTask | null;
    try {
      claim = await queue.claim();
    } catch {
      counters.errors += 1;
      return false;
    }
    if (claim === null) return false;
    await handleClaim(claim);
    return true;
  }

  return {
    start,
    stop,
    runOnce,
    stats() {
      return { ...depth, ...counters };
    },
  };
}
