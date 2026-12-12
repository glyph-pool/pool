import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import { bytesToHex } from "../mining/hash.ts";
import {
  evaluateShareRating,
  FRAME_WIDTH,
  isRootParent,
  MAX_SHIFT,
  shareCreditWeight,
} from "../mining/job.ts";
import { jobs, shares, verdicts } from "../mining/schema.ts";
import { submissionIdempotencyKey } from "../provider/idempotency.ts";
import type {
  AntSubmit,
  LookupOptions,
  SolutionLookup,
  SolutionReceipt,
  SolutionVerdict,
  SubmissionOptions,
} from "../provider/index.ts";
import { isProviderError, isRetryableProviderError, truncateDetail } from "../provider/index.ts";
import { applyOnchainRecord, beatsRecord, readRecordGate } from "./record.ts";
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
  /**
   * How long an accepted-but-not-onchain solution is reconciled before it is
   * finalized stale with no credit. Zero disables expiry (sweep forever).
   */
  uncommittedTimeoutMs?: number;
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
  providerShift?: number;
  onchainTick?: number;
  onchainIndex?: number;
  onchainCommittedAt?: Date;
}

interface Candidate {
  shareId: string;
  jobId: string;
  userId: string;
  nonce: bigint;
  solution: Uint8Array;
  solutionHash: Uint8Array;
  score: bigint | null;
  shift: number | null;
  parentScore: bigint | null;
  parentShift: number | null;
  epoch: number;
  anchorTick: number;
  parentTick: number;
  parentIndex: number;
  jobParentShift: number;
  identity: string | null;
  mappingEpoch: number | null;
  mappingAnchorTick: number | null;
  mappingParentTick: number | null;
  mappingParentIndex: number | null;
  mappingParentShift: number | null;
  mappingParentDepth: number | null;
  poolThreshold: string | null;
  taskShiftLimit: number | null;
}

interface ClaimedSubmission {
  row: ProviderSubmissionRow;
  candidate: Candidate;
}

type SubmissionTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const SUBMISSION_STATES = [
  "pending",
  "awaiting_verdict",
  "accepted_uncommitted",
  "submitting",
] as const;

const ACCEPTED_UNCOMMITTED = "accepted_uncommitted";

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
  // Drizzle wraps driver errors in DrizzleQueryError; the PostgreSQL fields are
  // on the cause.
  if ("cause" in error && error.cause !== undefined && error.cause !== error) {
    const fromCause = uniqueViolationConstraint(error.cause);
    if (fromCause !== null) return fromCause;
  }
  if (!("code" in error) || error.code !== "23505") return null;
  if ("constraint_name" in error && typeof error.constraint_name === "string") {
    return error.constraint_name;
  }
  return "";
}

function foreignKeyViolation(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  // Drizzle wraps driver errors in DrizzleQueryError; the PostgreSQL fields are
  // on the cause.
  if ("cause" in error && error.cause !== undefined && error.cause !== error) {
    return foreignKeyViolation(error.cause);
  }
  return "code" in error && error.code === "23503";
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
  readonly #uncommittedTimeoutMs: number;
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
    this.#uncommittedTimeoutMs = options.uncommittedTimeoutMs ?? 3_600_000;
    this.#onError = options.onError;
    if (
      this.#batchSize <= 0 ||
      this.#baseBackoffMs <= 0 ||
      this.#maxBackoffMs < this.#baseBackoffMs ||
      this.#lockTtlMs <= 0 ||
      this.#uncommittedTimeoutMs < 0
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
      // One lookup for the whole batch instead of a statement per candidate.
      const solutionOwners = await this.#solutionOwners(candidates);
      for (const candidate of candidates) {
        const outcome = await this.#process(
          candidate,
          now,
          solutionOwners.get(bytesToHex(candidate.solutionHash)) ?? null,
        );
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
        shift: shares.shift,
        parentScore: shares.parentScore,
        parentShift: shares.parentShift,
        epoch: jobs.epoch,
        anchorTick: jobs.anchorTick,
        parentTick: jobs.parentTick,
        parentIndex: jobs.parentIndex,
        jobParentShift: jobs.parentShift,
        // Missing mappings still reach the worker so they can be journalled as
        // blocked instead of silently disappearing from the scan.
        identity: providerJobIdentities.identity,
        mappingEpoch: providerJobIdentities.epoch,
        mappingAnchorTick: providerJobIdentities.anchorTick,
        mappingParentTick: providerJobIdentities.parentTick,
        mappingParentIndex: providerJobIdentities.parentIndex,
        mappingParentShift: providerJobIdentities.parentShift,
        mappingParentDepth: providerJobIdentities.parentDepth,
        poolThreshold: providerJobIdentities.poolThreshold,
        taskShiftLimit: providerJobIdentities.taskShiftLimit,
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
      .leftJoin(providerJobIdentities, eq(providerJobIdentities.jobId, shares.jobId))
      .leftJoin(providerSubmissions, eq(providerSubmissions.shareId, shares.id))
      .where(and(eq(shares.final, false), due))
      .orderBy(asc(shares.receivedAt))
      .limit(this.#batchSize);

    return rows.map((row) => ({
      ...row,
      nonce: BigInt(row.nonce),
      score: row.score === null ? null : BigInt(row.score),
      parentScore: row.parentScore === null ? null : BigInt(row.parentScore),
    }));
  }

  async #process(
    candidate: Candidate,
    now: number,
    duplicateOwner: string | null,
  ): Promise<"skipped" | "submitted" | "finalized" | "retried" | "blocked"> {
    if (duplicateOwner && duplicateOwner !== candidate.shareId) {
      // The solution was already submitted once. A later share with the same
      // bytes is stale, not a provider rejection, and never earns credit.
      await this.#finalizeWithoutSubmission(candidate, {
        status: "stale",
        reasonCode: "SHARE_DUPLICATE",
        duplicate: false,
        providerStatus: "local_duplicate",
      });
      return "finalized";
    }
    if (!candidate.identity || candidate.score === null) {
      await this.#block(candidate, "job has no provider identity or verified score", now);
      return "blocked";
    }
    const binding = this.#bindingMismatch(candidate);
    if (binding) {
      await this.#block(candidate, binding, now);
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
    // Re-check the full depth gate before spending the provider deposit. The
    // recorded parent score is never enough: a non-root child must beat its
    // parent re-rated on this task data, and missing scorer inputs block.
    const evaluation = evaluateShareRating({
      score: candidate.score,
      shift: candidate.shift ?? undefined,
      shiftLimit: candidate.taskShiftLimit ?? undefined,
      threshold,
      parent:
        candidate.parentScore === null || candidate.parentShift === null
          ? undefined
          : { score: candidate.parentScore, shift: candidate.parentShift },
      parentIsRoot: isRootParent({
        tick: candidate.parentTick,
        index: candidate.parentIndex,
      }),
      jobParentShift: candidate.jobParentShift,
    });
    if (!evaluation.ok) {
      if (
        evaluation.reason === "SHIFT_UNAVAILABLE" ||
        evaluation.reason === "PARENT_RATING_UNAVAILABLE"
      ) {
        await this.#block(
          candidate,
          `share cannot prove depth acceptance (${evaluation.reason})`,
          now,
        );
        return "blocked";
      }
      await this.#finalize(candidate, now, {
        status: "rejected",
        reasonCode: evaluation.reason,
        ...(candidate.parentScore === null ? {} : { providerScore: candidate.parentScore }),
      });
      return "finalized";
    }
    // Provider "record" means a new best for the identity. A child that does
    // not strictly beat its re-rated parent cannot be a new best; submitting it
    // only produces unscorable/accepted-uncommitted noise.
    if (
      !isRootParent({ tick: candidate.parentTick, index: candidate.parentIndex }) &&
      candidate.parentScore !== null &&
      candidate.parentShift !== null &&
      candidate.score !== null &&
      candidate.shift !== null &&
      (candidate.shift < candidate.parentShift ||
        (candidate.shift === candidate.parentShift && candidate.score >= candidate.parentScore))
    ) {
      await this.#finalize(candidate, now, {
        status: "rejected",
        reasonCode: "PARENT_NOT_BEATEN",
        providerScore: candidate.parentScore,
      });
      return "finalized";
    }
    // The record gate is additional to the parent gate: a share that cannot
    // strictly beat the identity's current record (or, absent one, the best
    // observed provider node) is rejected before the provider call.
    const recordGate = await readRecordGate(this.#database, candidate.identity, candidate.epoch);
    if (
      recordGate.tuple !== null &&
      candidate.shift !== null &&
      candidate.score !== null &&
      !beatsRecord({ shift: candidate.shift, error: candidate.score }, recordGate.tuple)
    ) {
      await this.#finalize(candidate, now, {
        status: "rejected",
        reasonCode: "NOT_A_RECORD",
        providerScore: recordGate.tuple.error,
      });
      return "finalized";
    }
    if (
      candidate.score > BigInt(Number.MAX_SAFE_INTEGER) ||
      !Number.isInteger(candidate.shift) ||
      candidate.shift === null ||
      candidate.shift < 0 ||
      candidate.shift > MAX_SHIFT
    ) {
      await this.#block(candidate, "claimed score or shift does not fit the provider integer", now);
      return "blocked";
    }

    const submission = this.#submitPayload(candidate);
    let verdict: SolutionVerdict;
    try {
      verdict = await this.#client.submitSolution(submission, {
        idempotencyKey: row.idempotencyKey,
      });
    } catch (error) {
      return await this.#handleFailure(candidate, row, error, now);
    }
    // The provider call already happened. A persistence failure from here on
    // must not be interpreted as a provider failure (which would resubmit and
    // permanently consume the solution's one journal row). Leave the claim in
    // `submitting`; the lock expires and the next run reconciles by reference
    // or resubmits with the same idempotency key.
    try {
      await this.#applyVerdict(candidate, verdict, now);
    } catch (error) {
      this.#report(candidate.shareId, error);
      return "blocked";
    }
    return "submitted";
  }

  /**
   * The persisted `jobId -> provider identity` mapping is the submission's
   * binding. A mapping that disagrees with the job row means the submit payload
   * cannot be trusted, so the share is blocked rather than submitted.
   */
  #bindingMismatch(candidate: Candidate): string | null {
    if (candidate.mappingEpoch !== candidate.epoch) {
      return `job identity mapping epoch ${candidate.mappingEpoch ?? "missing"} does not match job epoch ${candidate.epoch}`;
    }
    if (candidate.mappingAnchorTick !== candidate.anchorTick) {
      return `job identity mapping anchor ${candidate.mappingAnchorTick ?? "missing"} does not match job anchor ${candidate.anchorTick}`;
    }
    if (
      candidate.mappingParentTick !== null &&
      candidate.mappingParentTick !== candidate.parentTick
    ) {
      return "job identity mapping parent tick does not match the job";
    }
    if (
      candidate.mappingParentIndex !== null &&
      candidate.mappingParentIndex !== candidate.parentIndex
    ) {
      return "job identity mapping parent index does not match the job";
    }
    if (
      candidate.mappingParentShift !== null &&
      candidate.mappingParentShift !== candidate.jobParentShift
    ) {
      return "job identity mapping parent shift does not match the job";
    }
    return null;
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

  async #solutionOwners(candidates: readonly Candidate[]): Promise<Map<string, string>> {
    const hashes = new Map<string, Uint8Array>();
    for (const candidate of candidates) {
      hashes.set(bytesToHex(candidate.solutionHash), candidate.solutionHash);
    }
    if (hashes.size === 0) return new Map();
    const rows = await this.#database
      .select({
        shareId: providerSubmissions.shareId,
        solutionHash: providerSubmissions.solutionHash,
      })
      .from(providerSubmissions)
      .where(inArray(providerSubmissions.solutionHash, [...hashes.values()]));
    return new Map(rows.map((row) => [bytesToHex(row.solutionHash), row.shareId]));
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
      // The share can disappear between the batch scan and this insert (for
      // example a concurrent cleanup); there is nothing left to journal.
      if (foreignKeyViolation(error)) return null;
      const constraint = uniqueViolationConstraint(error);
      if (constraint === "provider_submissions_solution_hash_unique") {
        await this.#finalizeWithoutSubmission(candidate, {
          status: "stale",
          reasonCode: "SHARE_DUPLICATE",
          duplicate: false,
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
        submittedAt: sql`coalesce(${providerSubmissions.submittedAt}, ${nowDate.toISOString()}::timestamptz)`,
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
      await this.#holdForOnchain(candidate, verdict.dedupId, now);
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

  /**
   * Provider acceptance is provisional until the solution is committed
   * on-chain. The share stays non-final with state `accepted_uncommitted`, so a
   * later retraction cannot leave a credited verdict behind.
   */
  async #holdForOnchain(candidate: Candidate, reference: string, now: number): Promise<void> {
    let receipt: SolutionReceipt | undefined;
    try {
      receipt = await this.#lookupReceipt(reference);
    } catch {
      receipt = undefined;
    }
    if (receipt?.onchain) {
      await this.#finalize(candidate, now, this.#acceptedOutcome(receipt, reference));
      return;
    }
    const rejected = receipt ? this.#receiptRejection(receipt, reference) : null;
    if (rejected) {
      await this.#finalize(candidate, now, rejected);
      return;
    }
    await this.#scheduleRetry(candidate.shareId, now, {
      state: ACCEPTED_UNCOMMITTED,
      providerStatus: receipt?.status ?? "accepted",
      providerVerdict: "accepted",
      providerReference: reference,
    });
  }

  async #lookupReceipt(dedupId: string): Promise<SolutionReceipt | undefined> {
    const lookup = await this.#client.lookupSolutions([dedupId]);
    return lookup.solutions?.find((entry) => entry.dedupId === dedupId);
  }

  /** Provider acceptance plus an on-chain commit is the only credited outcome. */
  #acceptedOutcome(receipt: SolutionReceipt, reference: string): FinalizeOutcome {
    // The provider score is authoritative. Its shift is used only when the
    // protocol range holds; a malformed value would otherwise make the final
    // verdict unwritable and permanently wedge receipt reconciliation. The
    // local, already depth-checked shift is the conservative fallback.
    const providerShift =
      receipt.computedShift !== undefined &&
      Number.isSafeInteger(receipt.computedShift) &&
      receipt.computedShift >= 0 &&
      receipt.computedShift <= MAX_SHIFT
        ? receipt.computedShift
        : undefined;
    return {
      status: "accepted",
      providerStatus: "accepted",
      providerVerdict: "accepted",
      providerReference: reference,
      ...(this.#resolveProviderScore && receipt.computedScore !== undefined
        ? { providerScore: BigInt(receipt.computedScore) }
        : {}),
      ...(providerShift === undefined ? {} : { providerShift }),
      ...(receipt.onchain === null
        ? {}
        : {
            onchainTick: receipt.onchain.tick,
            onchainIndex: receipt.onchain.index,
            onchainCommittedAt: new Date(receipt.onchain.committedSeenAt),
          }),
    };
  }

  /**
   * Map a final provider receipt to a share verdict. A receipt retracted for a
   * stale reason (parent gone, expired, epoch closed) is `stale`; any other
   * rejection stays `rejected`. Neither earns credit.
   */
  #receiptRejection(receipt: SolutionReceipt, reference: string): FinalizeOutcome | null {
    if (receipt.status !== "rejected" && receipt.status !== "expired") return null;
    const reason = receipt.rejectReason;
    const stale =
      receipt.status === "expired" ||
      reason === "expired" ||
      reason === "parent_gone" ||
      reason === "epoch_not_mining" ||
      reason === "parent_before_epoch";
    return {
      status: stale ? "stale" : "rejected",
      reasonCode:
        receipt.status === "expired"
          ? "DEADLINE_PASSED"
          : stale
            ? "PROVIDER_STALE"
            : "PROVIDER_REJECTED",
      providerStatus: receipt.status,
      providerVerdict: reason ?? receipt.status,
      providerReference: reference,
      ...(receipt.computedScore === undefined
        ? {}
        : { providerScore: BigInt(receipt.computedScore) }),
    };
  }

  async #resolveVerdict(claimed: ClaimedSubmission, now: number): Promise<void> {
    const reference = claimed.row.providerReference;
    if (!reference) return;
    const wasAccepted = claimed.row.providerVerdict === "accepted";
    try {
      const receipt = await this.#lookupReceipt(reference);
      if (!receipt) {
        // A provider that never returns the receipt must not park an accepted
        // share forever: the onchain window applies to the missing case too.
        if (wasAccepted && this.#uncommittedTimedOut(claimed.row, now)) {
          await this.#finalize(claimed.candidate, now, {
            status: "stale",
            reasonCode: "PROVIDER_UNCOMMITTED",
            providerStatus: "lookup_missing",
            providerVerdict: "uncommitted_timeout",
            providerReference: reference,
          });
          return;
        }
        await this.#scheduleRetry(claimed.candidate.shareId, now, {
          state: wasAccepted ? ACCEPTED_UNCOMMITTED : "awaiting_verdict",
          providerReference: reference,
        });
        return;
      }
      if (receipt.onchain) {
        await this.#finalize(claimed.candidate, now, this.#acceptedOutcome(receipt, reference));
        return;
      }
      const rejected = this.#receiptRejection(receipt, reference);
      if (rejected) {
        await this.#finalize(claimed.candidate, now, rejected);
        return;
      }

      const accepted = wasAccepted || receipt.status === "scored";
      if (accepted && this.#uncommittedTimedOut(claimed.row, now)) {
        await this.#finalize(claimed.candidate, now, {
          status: "stale",
          reasonCode: "PROVIDER_UNCOMMITTED",
          providerStatus: receipt.status,
          providerVerdict: "uncommitted_timeout",
          providerReference: reference,
        });
        return;
      }
      await this.#scheduleRetry(claimed.candidate.shareId, now, {
        state: accepted ? ACCEPTED_UNCOMMITTED : "awaiting_verdict",
        providerStatus: receipt.status,
        ...(accepted ? { providerVerdict: "accepted" } : {}),
        providerReference: reference,
      });
    } catch (error) {
      // A lookup failure is not a provider verdict. It must never rewrite an
      // accepted share as rejected; it is retried, and only the explicit
      // uncommitted window may finalize it stale. A pending reference stays
      // pending instead of being rejected by a transient lookup 404/5xx.
      if (wasAccepted && this.#uncommittedTimedOut(claimed.row, now)) {
        await this.#finalize(claimed.candidate, now, {
          status: "stale",
          reasonCode: "PROVIDER_UNCOMMITTED",
          providerStatus: "lookup_failed",
          providerVerdict: "uncommitted_timeout",
          providerReference: reference,
        });
        return;
      }
      await this.#scheduleRetry(
        claimed.candidate.shareId,
        now,
        {
          state: wasAccepted ? ACCEPTED_UNCOMMITTED : "awaiting_verdict",
          providerStatus: "lookup_failed",
          ...(wasAccepted ? { providerVerdict: "accepted" } : {}),
          providerReference: reference,
        },
        error,
        isProviderError(error) ? error.retryAfterMs : undefined,
      );
    }
  }

  #uncommittedTimedOut(row: ProviderSubmissionRow, now: number): boolean {
    if (this.#uncommittedTimeoutMs === 0) return false;
    const since = (row.submittedAt ?? row.createdAt).getTime();
    return now - since > this.#uncommittedTimeoutMs;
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

  async #scheduleRetry(
    shareId: string,
    now: number,
    fields: {
      state: "pending" | "awaiting_verdict" | "accepted_uncommitted";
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

  /**
   * Record a durable blocked journal row without guessing a submission. The
   * insert covers shares that were never claimed (missing identity, score or
   * binding); the update moves an already-claimed row back to `blocked`.
   */
  async #block(candidate: Candidate, message: string, now: number): Promise<void> {
    const nowDate = new Date(now);
    try {
      await this.#database
        .insert(providerSubmissions)
        .values({
          shareId: candidate.shareId,
          jobId: candidate.jobId,
          identity: candidate.identity ?? "",
          epoch: candidate.epoch,
          solutionHash: candidate.solutionHash,
          idempotencyKey: `blocked-${candidate.shareId}`,
          state: "blocked",
          attempts: 0,
          lastError: truncateDetail(message),
          updatedAt: nowDate,
        })
        .onConflictDoNothing({ target: providerSubmissions.shareId });
    } catch (error) {
      if (foreignKeyViolation(error)) return;
      if (uniqueViolationConstraint(error) !== "provider_submissions_solution_hash_unique") {
        throw error;
      }
    }
    await this.#database
      .update(providerSubmissions)
      .set({
        state: "blocked",
        lastError: truncateDetail(message),
        lockedUntil: null,
        updatedAt: nowDate,
      })
      .where(eq(providerSubmissions.shareId, candidate.shareId));
  }

  /** Finalize a share without a provider row (solution already submitted). */
  async #finalizeWithoutSubmission(candidate: Candidate, outcome: FinalizeOutcome): Promise<void> {
    await this.#database.transaction(async (tx) => {
      const conflict = await this.#writeFinalVerdict(tx, candidate, outcome);
      if (conflict) this.#reportFinalConflict(candidate.shareId, conflict);
    });
  }

  async #finalize(candidate: Candidate, now: number, outcome: FinalizeOutcome): Promise<void> {
    await this.#database.transaction(async (tx) => {
      const conflict = await this.#writeFinalVerdict(tx, candidate, outcome);
      if (conflict) {
        this.#reportFinalConflict(candidate.shareId, conflict);
        await tx
          .update(providerSubmissions)
          .set({
            state: "final_conflict",
            providerStatus: conflict.providerStatus ?? null,
            providerVerdict: conflict.providerVerdict ?? null,
            providerReference: conflict.providerReference ?? null,
            lastError: `late ${conflict.status} outcome ignored: share is already final`,
            lockedUntil: null,
            nextAttemptAt: null,
            updatedAt: new Date(now),
          })
          .where(eq(providerSubmissions.shareId, candidate.shareId));
        return;
      }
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
          onchainTick: outcome.onchainTick ?? null,
          onchainIndex: outcome.onchainIndex ?? null,
          onchainCommittedAt: outcome.onchainCommittedAt ?? null,
          lastError: null,
          lockedUntil: null,
          nextAttemptAt: null,
          finalizedAt: new Date(now),
          updatedAt: new Date(now),
        })
        .where(eq(providerSubmissions.shareId, candidate.shareId));
      if (
        outcome.status === "accepted" &&
        candidate.identity !== null &&
        outcome.onchainTick !== undefined &&
        outcome.onchainIndex !== undefined &&
        outcome.onchainCommittedAt !== undefined
      ) {
        const shift = outcome.providerShift ?? candidate.shift;
        const error = outcome.providerScore ?? (candidate.score === null ? null : candidate.score);
        if (shift !== null && error !== null) {
          await applyOnchainRecord(tx, {
            identity: candidate.identity,
            epoch: candidate.epoch,
            shift,
            error,
            tick: outcome.onchainTick,
            index: outcome.onchainIndex,
            committedAt: outcome.onchainCommittedAt,
            observedAt: new Date(now),
          });
        }
      }
    });
  }

  /**
   * Writes the provider verdict once. A share that is already final is never
   * rewritten: a late retraction or revision is reported for operator
   * reconciliation instead of silently reversing history.
   */
  async #writeFinalVerdict(
    tx: SubmissionTransaction,
    candidate: Candidate,
    outcome: FinalizeOutcome,
  ): Promise<FinalizeOutcome | null> {
    const current = await tx
      .select({
        final: shares.final,
        status: shares.status,
        score: shares.score,
        shift: shares.shift,
      })
      .from(shares)
      .where(eq(shares.id, candidate.shareId))
      .limit(1)
      .for("update");
    const share = current[0];
    if (!share) return null;
    if (share.final) {
      return share.status === outcome.status ? null : outcome;
    }
    const score = share.score === null ? candidate.score : BigInt(share.score);
    if (outcome.status === "accepted" && (score === null || share.shift === null)) {
      outcome = { status: "rejected", reasonCode: "SHARE_INVALID" };
    }
    const shift = outcome.providerShift ?? share.shift ?? candidate.shift ?? 0;
    const verdictScore =
      outcome.providerScore === undefined ? (score === null ? null : score) : outcome.providerScore;
    const credit =
      outcome.status === "accepted" && verdictScore !== null
        ? shareCreditWeight(verdictScore, shift, {
            poolThreshold:
              candidate.poolThreshold === null ? FRAME_WIDTH : BigInt(candidate.poolThreshold),
            parentScore: candidate.parentScore,
            parentShift: candidate.parentShift ?? 0,
            parentDepth: candidate.mappingParentDepth ?? 0,
          })
        : null;

    await tx
      .insert(verdicts)
      .values({
        shareId: candidate.shareId,
        stage: "provider",
        status: outcome.status,
        final: true,
        reasonCode: outcome.reasonCode ?? null,
        score: verdictScore === null ? null : verdictScore.toString(),
        shift,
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
    return null;
  }

  #reportFinalConflict(shareId: string, outcome: FinalizeOutcome): void {
    this.#report(
      shareId,
      new Error(
        `provider outcome ${outcome.status} ignored: share is already final; reconcile out of band`,
      ),
    );
  }

  #errorMessage(error: unknown): string {
    if (error instanceof Error) return truncateDetail(error.message);
    return truncateDetail(String(error));
  }

  #report(shareId: string, error: unknown): void {
    this.#onError?.({ shareId, message: this.#errorMessage(error) });
  }
}
