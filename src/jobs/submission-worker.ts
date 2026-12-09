import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import { bytesToHex } from "../mining/hash.ts";
import { jobs, shares, verdicts } from "../mining/schema.ts";
import { submissionIdempotencyKey } from "../provider/idempotency.ts";
import type {
  AntSubmit,
  LookupOptions,
  SolutionLookup,
  SolutionVerdict,
  SubmissionOptions,
} from "../provider/index.ts";
import { isProviderError, isRetryableProviderError, truncateDetail } from "../provider/index.ts";
import {
  type ProviderSubmissionRow,
  providerJobIdentities,
  providerSubmissions,
} from "./schema.ts";

/** Provider read/write surface needed by the submission worker. */
export interface ProviderSubmissionClient {
  submitSolution(input: AntSubmit, options?: SubmissionOptions): Promise<SolutionVerdict>;
  lookupSolutions(dedupIds: string[], options?: LookupOptions): Promise<SolutionLookup>;
}

export interface ProviderSubmissionWorkerOptions {
  client: ProviderSubmissionClient;
  database?: Db;
  clock?: () => number;
  batchSize?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** How long one worker claims a row before another may take over. */
  lockTtlMs?: number;
  /** Best-effort provider re-score lookup after acceptance; never changes credit. */
  resolveProviderScore?: boolean;
  onError?: (event: { shareId: string; message: string }) => void;
}

export interface SubmissionRunSummary {
  scanned: number;
  skipped: number;
  submitted: number;
  finalized: number;
  retried: number;
  blocked: number;
}

type FinalStatus = "accepted" | "rejected" | "stale";

interface FinalizeOutcome {
  status: FinalStatus;
  reasonCode?: string;
  duplicate?: boolean;
  providerStatus?: string;
  providerVerdict?: string;
  providerReference?: string;
  providerScore?: bigint;
}

interface Candidate {
  shareId: string;
  jobId: string;
  userId: string;
  nonce: bigint;
  solution: Uint8Array;
  solutionHash: Uint8Array;
  score: bigint | null;
  epoch: number;
  anchorTick: number;
  parentTick: number;
  parentIndex: number;
  identity: string | null;
  poolThreshold: string | null;
}

interface ClaimedSubmission {
  row: ProviderSubmissionRow;
  candidate: Candidate;
}

type SubmissionTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const SUBMISSION_STATES = ["pending", "awaiting_verdict", "submitting"] as const;

function providerReasonCode(verdict: SolutionVerdict["verdict"]): string {
  switch (verdict) {
    case "duplicate":
      return "SHARE_DUPLICATE";
    case "bad_anchor":
    case "anchor_before_epoch":
      return "ANCHOR_MISMATCH";
    case "expired":
    case "parent_gone":
    case "epoch_not_mining":
    case "parent_before_epoch":
      return "PROVIDER_STALE";
    case "unacceptable":
      return "SCORE_ABOVE_THRESHOLD";
    case "publish_failed":
    case "publish_rejected":
    case "unscorable":
    case "non_canonical":
    case "parent_unknown":
    case "claim_mismatch":
      return "PROVIDER_REJECTED";
    default:
      return "PROVIDER_REJECTED";
  }
}

function isStaleVerdict(verdict: SolutionVerdict): boolean {
  return (
    verdict.status === "expired" ||
    verdict.verdict === "expired" ||
    verdict.verdict === "parent_gone" ||
    verdict.verdict === "epoch_not_mining" ||
    verdict.verdict === "anchor_before_epoch" ||
    verdict.verdict === "parent_before_epoch"
  );
}

function uniqueViolationConstraint(error: unknown): string | null {
  if (error === null || typeof error !== "object") return null;
  if (!("code" in error) || error.code !== "23505") return null;
  if ("constraint_name" in error && typeof error.constraint_name === "string") {
    return error.constraint_name;
  }
  return "";
}

/**
 * Durable provider submission worker.
 *
 * It scans accepted, non-final shares, binds them to the job's persisted
 * provider identity, re-checks the provider error-count threshold, and submits
 * at most once per solution. The journal row is written before the network
 * call, the idempotency key is derived from the immutable submit payload, and a
 * unique solution hash prevents a second submission even across restarts.
 */
export class ProviderSubmissionWorker {
  readonly #client: ProviderSubmissionClient;
  readonly #database: Db;
  readonly #clock: () => number;
  readonly #batchSize: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #lockTtlMs: number;
  readonly #resolveProviderScore: boolean;
  readonly #onError: ((event: { shareId: string; message: string }) => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running = false;

  constructor(options: ProviderSubmissionWorkerOptions) {
    this.#client = options.client;
    this.#database = options.database ?? db;
    this.#clock = options.clock ?? Date.now;
    this.#batchSize = options.batchSize ?? 50;
    this.#baseBackoffMs = options.baseBackoffMs ?? 1_000;
    this.#maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.#lockTtlMs = options.lockTtlMs ?? 30_000;
    this.#resolveProviderScore = options.resolveProviderScore ?? true;
    this.#onError = options.onError;
    if (
      this.#batchSize <= 0 ||
      this.#baseBackoffMs <= 0 ||
      this.#maxBackoffMs < this.#baseBackoffMs ||
      this.#lockTtlMs <= 0
    ) {
      throw new Error("submission worker durations and batch size must be positive");
    }
  }

  start(intervalMs = 1_000): void {
    if (this.#timer !== null) return;
    const tick = async (): Promise<void> => {
      try {
        await this.runOnce();
      } catch (error) {
        this.#report("", error);
      } finally {
        this.#timer = setTimeout(() => void tick(), intervalMs);
        this.#timer.unref?.();
      }
    };
    this.#timer = setTimeout(() => void tick(), 0);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  async runOnce(): Promise<SubmissionRunSummary> {
    if (this.#running) {
      return { scanned: 0, skipped: 0, submitted: 0, finalized: 0, retried: 0, blocked: 0 };
    }
    this.#running = true;
    const summary: SubmissionRunSummary = {
      scanned: 0,
      skipped: 0,
      submitted: 0,
      finalized: 0,
      retried: 0,
      blocked: 0,
    };
    try {
      const now = this.#clock();
      const candidates = await this.#candidates(now);
      summary.scanned = candidates.length;
      for (const candidate of candidates) {
        const outcome = await this.#process(candidate, now);
        summary[outcome] += 1;
      }
      return summary;
    } finally {
      this.#running = false;
    }
  }

  async #candidates(now: number): Promise<Candidate[]> {
    const due = or(
      isNull(providerSubmissions.state),
      and(
        inArray(providerSubmissions.state, [...SUBMISSION_STATES]),
        or(
          isNull(providerSubmissions.nextAttemptAt),
          lte(providerSubmissions.nextAttemptAt, new Date(now)),
        ),
      ),
    );
    const rows = await this.#database
      .select({
        shareId: shares.id,
        jobId: shares.jobId,
        userId: shares.userId,
        nonce: shares.nonce,
        solution: shares.solution,
        solutionHash: shares.solutionHash,
        score: shares.score,
        epoch: jobs.epoch,
        anchorTick: jobs.anchorTick,
        parentTick: jobs.parentTick,
        parentIndex: jobs.parentIndex,
        identity: providerJobIdentities.identity,
        poolThreshold: providerJobIdentities.poolThreshold,
      })
      .from(shares)
      .innerJoin(jobs, eq(jobs.id, shares.jobId))
      .innerJoin(
        verdicts,
        and(
          eq(verdicts.shareId, shares.id),
          eq(verdicts.stage, "pool"),
          eq(verdicts.status, "accepted"),
        ),
      )
      .innerJoin(providerJobIdentities, eq(providerJobIdentities.jobId, shares.jobId))
      .leftJoin(providerSubmissions, eq(providerSubmissions.shareId, shares.id))
      .where(and(eq(shares.final, false), due))
      .orderBy(asc(shares.receivedAt))
      .limit(this.#batchSize);

    return rows.map((row) => ({
      ...row,
      nonce: BigInt(row.nonce),
      score: row.score === null ? null : BigInt(row.score),
    }));
  }

  async #process(
    candidate: Candidate,
    now: number,
  ): Promise<"skipped" | "submitted" | "finalized" | "retried" | "blocked"> {
    const duplicate = await this.#findBySolutionHash(candidate.solutionHash);
    if (duplicate && duplicate !== candidate.shareId) {
      await this.#finalizeWithoutSubmission(candidate, {
        status: "rejected",
        reasonCode: "SHARE_DUPLICATE",
        duplicate: true,
        providerStatus: "local_duplicate",
      });
      return "finalized";
    }
    if (!candidate.identity || candidate.score === null) {
      await this.#block(candidate, "job has no provider identity or verified score", now);
      return "blocked";
    }

    const claimed = await this.#claim(candidate, now);
    if (!claimed) return "skipped";

    const { row } = claimed;
    if (row.providerReference) {
      await this.#resolveVerdict(claimed, now);
      return "retried";
    }

    if (candidate.solution.byteLength !== 32) {
      await this.#finalize(candidate, now, {
        status: "rejected",
        reasonCode: "SHARE_INVALID",
      });
      return "finalized";
    }
    const threshold = candidate.poolThreshold === null ? null : BigInt(candidate.poolThreshold);
    if (threshold === null) {
      await this.#block(candidate, "job has no provider threshold mapping", now);
      return "blocked";
    }
    // bpp9000 score is an error count: lower is better and the provider accepts
    // `score <= threshold`. Re-check here so a gateway/mapping bug can never
    // submit a known-unacceptable solution.
    if (candidate.score > threshold) {
      await this.#finalize(candidate, now, {
        status: "rejected",
        reasonCode: "SCORE_ABOVE_THRESHOLD",
      });
      return "finalized";
    }
    if (candidate.score > BigInt(Number.MAX_SAFE_INTEGER)) {
      await this.#block(candidate, "claimed score does not fit the provider integer", now);
      return "blocked";
    }

    const submission = this.#submitPayload(candidate);
    try {
      const verdict = await this.#client.submitSolution(submission, {
        idempotencyKey: row.idempotencyKey,
      });
      await this.#applyVerdict(candidate, verdict, now);
      return "submitted";
    } catch (error) {
      return await this.#handleFailure(candidate, row, error, now);
    }
  }

  #submitPayload(candidate: Candidate): AntSubmit {
    if (!candidate.identity || candidate.score === null) {
      throw new Error("candidate is missing identity or score");
    }
    return {
      epoch: candidate.epoch,
      identity: candidate.identity,
      parentTick: candidate.parentTick,
      parentIndex: candidate.parentIndex,
      anchorTick: candidate.anchorTick,
      claimedScore: Number(candidate.score),
      // The provider nonce is the full 32-byte Qubic nonce. GPP/1's uint64
      // `nonce` is only the search-index/dedup hint; the bytes live in solution.
      nonce: bytesToHex(candidate.solution),
    };
  }

  async #findBySolutionHash(solutionHash: Uint8Array): Promise<string | null> {
    const rows = await this.#database
      .select({ shareId: providerSubmissions.shareId })
      .from(providerSubmissions)
      .where(eq(providerSubmissions.solutionHash, solutionHash))
      .limit(1);
    return rows[0]?.shareId ?? null;
  }

  async #claim(candidate: Candidate, now: number): Promise<ClaimedSubmission | null> {
    if (!candidate.identity || candidate.score === null) return null;
    const submission = this.#submitPayload(candidate);
    const idempotencyKey = submissionIdempotencyKey(submission);
    const nowDate = new Date(now);

    try {
      await this.#database
        .insert(providerSubmissions)
        .values({
          shareId: candidate.shareId,
          jobId: candidate.jobId,
          identity: candidate.identity,
          epoch: candidate.epoch,
          solutionHash: candidate.solutionHash,
          idempotencyKey,
          state: "pending",
          attempts: 0,
          nextAttemptAt: nowDate,
        })
        .onConflictDoNothing({ target: providerSubmissions.shareId });
    } catch (error) {
      const constraint = uniqueViolationConstraint(error);
      if (constraint === "provider_submissions_solution_hash_unique") {
        await this.#finalizeWithoutSubmission(candidate, {
          status: "rejected",
          reasonCode: "SHARE_DUPLICATE",
          duplicate: true,
          providerStatus: "local_duplicate",
        });
        return null;
      }
      throw error;
    }

    const updated = await this.#database
      .update(providerSubmissions)
      .set({
        state: "submitting",
        attempts: sql`${providerSubmissions.attempts} + 1`,
        lockedUntil: new Date(now + this.#lockTtlMs),
        updatedAt: nowDate,
      })
      .where(
        and(
          eq(providerSubmissions.shareId, candidate.shareId),
          inArray(providerSubmissions.state, [...SUBMISSION_STATES]),
          or(
            isNull(providerSubmissions.lockedUntil),
            lte(providerSubmissions.lockedUntil, nowDate),
          ),
          or(
            isNull(providerSubmissions.nextAttemptAt),
            lte(providerSubmissions.nextAttemptAt, nowDate),
          ),
        ),
      )
      .returning();

    const row = updated[0];
    if (!row) return null;
    return { row, candidate };
  }

  async #applyVerdict(candidate: Candidate, verdict: SolutionVerdict, now: number): Promise<void> {
    if (verdict.status === "pending") {
      await this.#scheduleRetry(candidate.shareId, now, {
        state: "awaiting_verdict",
        providerStatus: verdict.status,
        providerVerdict: verdict.verdict,
        providerReference: verdict.dedupId,
      });
      return;
    }

    if (verdict.status === "accepted" && verdict.verdict === "accepted") {
      const providerScore = this.#resolveProviderScore
        ? await this.#lookupProviderScore(verdict.dedupId)
        : undefined;
      const outcome: FinalizeOutcome = {
        status: "accepted",
        providerStatus: verdict.status,
        providerVerdict: verdict.verdict,
        providerReference: verdict.dedupId,
      };
      if (providerScore !== undefined) outcome.providerScore = providerScore;
      await this.#finalize(candidate, now, outcome);
      return;
    }

    if (verdict.verdict === "duplicate") {
      await this.#finalize(candidate, now, {
        status: "rejected",
        reasonCode: "SHARE_DUPLICATE",
        duplicate: true,
        providerStatus: verdict.status,
        providerVerdict: verdict.verdict,
        providerReference: verdict.dedupId,
      });
      return;
    }

    const stale = isStaleVerdict(verdict);
    await this.#finalize(candidate, now, {
      status: stale ? "stale" : "rejected",
      reasonCode: providerReasonCode(verdict.verdict),
      providerStatus: verdict.status,
      providerVerdict: verdict.verdict,
      providerReference: verdict.dedupId,
    });
  }

  async #resolveVerdict(claimed: ClaimedSubmission, now: number): Promise<void> {
    const reference = claimed.row.providerReference;
    if (!reference) return;
    try {
      const lookup = await this.#client.lookupSolutions([reference]);
      const receipt = lookup.solutions?.find((entry) => entry.dedupId === reference);
      if (!receipt) {
        await this.#scheduleRetry(claimed.candidate.shareId, now, {
          state: "awaiting_verdict",
          providerReference: reference,
        });
        return;
      }
      if (receipt.status === "rejected" || receipt.status === "expired") {
        const outcome: FinalizeOutcome = {
          status: receipt.status === "expired" ? "stale" : "rejected",
          reasonCode: receipt.status === "expired" ? "DEADLINE_PASSED" : "PROVIDER_REJECTED",
          providerStatus: receipt.status,
          providerReference: reference,
        };
        if (receipt.computedScore !== undefined) {
          outcome.providerScore = BigInt(receipt.computedScore);
        }
        await this.#finalize(claimed.candidate, now, outcome);
        return;
      }
      await this.#scheduleRetry(claimed.candidate.shareId, now, {
        state: "awaiting_verdict",
        providerStatus: receipt.status,
        providerReference: reference,
      });
    } catch (error) {
      await this.#handleFailure(claimed.candidate, claimed.row, error, now);
    }
  }

  async #handleFailure(
    candidate: Candidate,
    row: ProviderSubmissionRow,
    error: unknown,
    now: number,
  ): Promise<"retried" | "finalized" | "blocked"> {
    if (!isProviderError(error)) {
      this.#report(candidate.shareId, error);
      await this.#scheduleRetry(candidate.shareId, now, { state: "pending" }, error);
      return "retried";
    }
    if (isRetryableProviderError(error)) {
      await this.#scheduleRetry(
        candidate.shareId,
        now,
        { state: "pending" },
        error,
        error.retryAfterMs,
      );
      return "retried";
    }
    if (error.code === "conflict") {
      await this.#finalize(candidate, now, {
        status: "stale",
        reasonCode: "PROVIDER_STALE",
        providerStatus: "conflict",
        ...(row.providerReference ? { providerReference: row.providerReference } : {}),
      });
      return "finalized";
    }
    if (error.code === "validation" || error.code === "not_found") {
      await this.#finalize(candidate, now, {
        status: "rejected",
        reasonCode: "PROVIDER_REJECTED",
        providerStatus: error.code,
        ...(row.providerReference ? { providerReference: row.providerReference } : {}),
      });
      return "finalized";
    }
    this.#report(candidate.shareId, error);
    await this.#markFailed(candidate.shareId, now, error);
    return "blocked";
  }

  async #lookupProviderScore(dedupId: string): Promise<bigint | undefined> {
    try {
      const lookup = await this.#client.lookupSolutions([dedupId]);
      const receipt = lookup.solutions?.find((entry) => entry.dedupId === dedupId);
      if (receipt?.computedScore === undefined) return undefined;
      return BigInt(receipt.computedScore);
    } catch {
      return undefined;
    }
  }

  async #scheduleRetry(
    shareId: string,
    now: number,
    fields: {
      state: "pending" | "awaiting_verdict";
      providerStatus?: string;
      providerVerdict?: string;
      providerReference?: string;
    },
    error?: unknown,
    retryAfterMs?: number,
  ): Promise<void> {
    const attemptsRows = await this.#database
      .select({ attempts: providerSubmissions.attempts })
      .from(providerSubmissions)
      .where(eq(providerSubmissions.shareId, shareId))
      .limit(1);
    const attempts = attemptsRows[0]?.attempts ?? 1;
    const delay = this.#backoff(attempts, retryAfterMs);
    const update: Partial<typeof providerSubmissions.$inferInsert> = {
      state: fields.state,
      nextAttemptAt: new Date(now + delay),
      lockedUntil: null,
      updatedAt: new Date(now),
    };
    if (fields.providerStatus !== undefined) update.providerStatus = fields.providerStatus;
    if (fields.providerVerdict !== undefined) update.providerVerdict = fields.providerVerdict;
    if (fields.providerReference !== undefined) {
      update.providerReference = fields.providerReference;
    }
    if (error !== undefined) update.lastError = this.#errorMessage(error);
    await this.#database
      .update(providerSubmissions)
      .set(update)
      .where(eq(providerSubmissions.shareId, shareId));
  }

  #backoff(attempts: number, retryAfterMs?: number): number {
    if (retryAfterMs !== undefined) {
      return Math.min(this.#maxBackoffMs, Math.max(0, retryAfterMs));
    }
    const exponent = Math.max(0, Math.min(20, attempts - 1));
    return Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** exponent);
  }

  async #markFailed(shareId: string, now: number, error: unknown): Promise<void> {
    await this.#database
      .update(providerSubmissions)
      .set({
        state: "failed",
        lastError: this.#errorMessage(error),
        lockedUntil: null,
        updatedAt: new Date(now),
      })
      .where(eq(providerSubmissions.shareId, shareId));
  }

  async #block(candidate: Candidate, message: string, now: number): Promise<void> {
    if (!candidate.identity) {
      try {
        await this.#database
          .insert(providerSubmissions)
          .values({
            shareId: candidate.shareId,
            jobId: candidate.jobId,
            identity: "",
            epoch: candidate.epoch,
            solutionHash: candidate.solutionHash,
            idempotencyKey: `blocked-${candidate.shareId}`,
            state: "blocked",
            attempts: 0,
            lastError: truncateDetail(message),
            updatedAt: new Date(now),
          })
          .onConflictDoNothing({ target: providerSubmissions.shareId });
      } catch (error) {
        if (uniqueViolationConstraint(error) !== "provider_submissions_solution_hash_unique") {
          throw error;
        }
      }
      return;
    }
    await this.#database
      .update(providerSubmissions)
      .set({
        state: "blocked",
        lastError: truncateDetail(message),
        lockedUntil: null,
        updatedAt: new Date(now),
      })
      .where(eq(providerSubmissions.shareId, candidate.shareId));
  }

  /** Finalize a share without a provider row (solution already submitted). */
  async #finalizeWithoutSubmission(candidate: Candidate, outcome: FinalizeOutcome): Promise<void> {
    await this.#database.transaction(async (tx) => {
      await this.#writeFinalVerdict(tx, candidate, outcome);
    });
  }

  async #finalize(candidate: Candidate, now: number, outcome: FinalizeOutcome): Promise<void> {
    await this.#database.transaction(async (tx) => {
      await this.#writeFinalVerdict(tx, candidate, outcome);
      await tx
        .update(providerSubmissions)
        .set({
          state:
            outcome.status === "accepted"
              ? "accepted"
              : outcome.duplicate
                ? "duplicate"
                : outcome.status,
          providerStatus: outcome.providerStatus ?? null,
          providerVerdict: outcome.providerVerdict ?? null,
          providerReference: outcome.providerReference ?? null,
          providerScore:
            outcome.providerScore === undefined ? null : outcome.providerScore.toString(),
          lastError: null,
          lockedUntil: null,
          nextAttemptAt: null,
          finalizedAt: new Date(now),
          updatedAt: new Date(now),
        })
        .where(eq(providerSubmissions.shareId, candidate.shareId));
    });
  }

  async #writeFinalVerdict(
    tx: SubmissionTransaction,
    candidate: Candidate,
    outcome: FinalizeOutcome,
  ): Promise<void> {
    const current = await tx
      .select({ final: shares.final, score: shares.score })
      .from(shares)
      .where(eq(shares.id, candidate.shareId))
      .limit(1)
      .for("update");
    const share = current[0];
    if (!share) return;
    const score = share.score === null ? candidate.score : BigInt(share.score);
    if (share.final) return;
    if (outcome.status === "accepted" && score === null) {
      outcome = { status: "rejected", reasonCode: "SHARE_INVALID" };
    }
    const credit = outcome.status === "accepted" && score !== null ? score : null;
    const verdictScore =
      outcome.providerScore === undefined ? (score === null ? null : score) : outcome.providerScore;

    await tx
      .insert(verdicts)
      .values({
        shareId: candidate.shareId,
        stage: "provider",
        status: outcome.status,
        final: true,
        reasonCode: outcome.reasonCode ?? null,
        score: verdictScore === null ? null : verdictScore.toString(),
        credit: credit === null ? null : credit.toString(),
        providerStatus: outcome.providerStatus ?? null,
        providerReference: outcome.providerReference ?? null,
        duplicate: outcome.duplicate ?? false,
        revision: 1,
      })
      .onConflictDoNothing()
      .returning({ id: verdicts.id });

    await tx
      .update(shares)
      .set({ status: outcome.status, final: true })
      .where(eq(shares.id, candidate.shareId));
  }

  #errorMessage(error: unknown): string {
    if (error instanceof Error) return truncateDetail(error.message);
    return truncateDetail(String(error));
  }

  #report(shareId: string, error: unknown): void {
    this.#onError?.({ shareId, message: this.#errorMessage(error) });
  }
}
