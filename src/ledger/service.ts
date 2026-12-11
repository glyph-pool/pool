import { and, asc, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { type Db, db } from "../db/client.ts";
import { user } from "../db/schema.ts";
import { providerJobIdentities, providerSubmissions } from "../jobs/schema.ts";
import { jobs, shares, verdicts } from "../mining/schema.ts";
import { rigs } from "../rigs/schema.ts";
import {
  distributeProportional,
  formatUnits,
  hashCanonical,
  isValidQubicAddress,
  LedgerValidationError,
  MAX_SHIFT,
  parseUnits,
} from "./money.ts";
import { shareWeightV2, WEIGHT_FORMULA_V2 } from "./weighting.ts";
import { TREASURY_FEE_BPS } from "./economics.ts";
import { accountBalance, type Executor, LedgerError, postTransactionTx } from "./posting.ts";
import {
  accountModes,
  epochAllocations,
  identityBindings,
  ledgerAuditEvents,
  ledgerEpochWindows,
  ledgerTransactions,
  payoutDestinations,
  payoutRequests,
  revenueSettlements,
  shareCreditBatches,
  shareCredits,
} from "./schema.ts";

export type AccountingMode = "solo" | "pplns";
export type ModeSubjectType = "user" | "rig";

export interface Actor {
  type: "user" | "admin" | "system";
  id: string;
  requestId?: string;
}

export interface PayoutView {
  id: string;
  userId: string;
  amount: bigint;
  address: string;
  status: "requested" | "approved" | "paid" | "cancelled";
  txReference: string | null;
  requestedAt: Date;
  approvedAt: Date | null;
  paidAt: Date | null;
  cancelledAt: Date | null;
}

export interface ShareCreditView {
  shareId: string;
  userId: string;
  identity: string;
  mode: AccountingMode;
  workEpoch: number;
  providerScore: bigint;
  providerShift: number;
  weight: bigint;
  formula: string;
  weightDetails: unknown;
  evidence: "onchain" | "epoch_close";
  onchainTick: number | null;
  onchainIndex: number | null;
  createdAt: Date;
}

export interface UserCreditSummary {
  workEpoch: number;
  mode: AccountingMode | "mixed";
  shares: number;
  weight: bigint;
  identities: string[];
}

export interface DistributionAllocation {
  userId: string;
  mode: AccountingMode;
  weight: bigint;
  grossAmount: bigint;
  feeAmount: bigint;
  netAmount: bigint;
}

export interface DistributionResult {
  revenueEpoch: number;
  workEpoch: number;
  gross: bigint;
  fee: bigint;
  net: bigint;
  unallocated: bigint;
  weightsHash: string;
  ledgerTxnId: string;
  allocations: DistributionAllocation[];
}

const MAX_EPOCH = 2_147_483_647;
/** Worker journal state for a provider-accepted share without an on-chain commit. */
const ACCEPTED_UNCOMMITTED = "accepted_uncommitted";

function assertEpoch(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_EPOCH) {
    throw new LedgerValidationError(`${label} must be an integer in [0, ${MAX_EPOCH}]`);
  }
}

function assertText(value: string, label: string, max = 200): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new LedgerValidationError(
      `${label} must be a non-empty string of at most ${max} characters`,
    );
  }
}

function uniqueViolation(error: unknown, constraint: string): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "23505" &&
    "constraint_name" in error &&
    error.constraint_name === constraint
  );
}

export async function recordAudit(
  executor: Executor,
  actor: Actor,
  action: string,
  targetType: string,
  targetId: string,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await executor.insert(ledgerAuditEvents).values({
    actorType: actor.type === "system" ? "system" : actor.type,
    actorId: actor.id,
    action,
    targetType,
    targetId,
    requestId: actor.requestId ?? null,
    metadata: metadata ?? null,
  });
}

async function assertUserExists(userId: string, executor: Executor): Promise<void> {
  const rows = await executor
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (rows.length === 0) {
    throw new LedgerError("user_not_found", "user does not exist");
  }
}

async function assertRigExists(rigId: string, executor: Executor): Promise<{ userId: string }> {
  const rows = await executor
    .select({ userId: rigs.userId, revokedAt: rigs.revokedAt })
    .from(rigs)
    .where(eq(rigs.id, rigId))
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new LedgerError("rig_not_found", "rig does not exist");
  }
  if (row.revokedAt !== null) {
    throw new LedgerError("rig_revoked", "a revoked rig cannot be used for accounting");
  }
  return { userId: row.userId };
}

export async function resolveMode(
  userId: string,
  rigId: string | null,
  executor: Executor = db,
): Promise<AccountingMode> {
  if (rigId) {
    const rows = await executor
      .select({ mode: accountModes.mode })
      .from(accountModes)
      .where(and(eq(accountModes.subjectType, "rig"), eq(accountModes.subjectId, rigId)))
      .limit(1);
    const mode = rows[0]?.mode;
    if (mode === "solo" || mode === "pplns") return mode;
  }
  const rows = await executor
    .select({ mode: accountModes.mode })
    .from(accountModes)
    .where(and(eq(accountModes.subjectType, "user"), eq(accountModes.subjectId, userId)))
    .limit(1);
  const mode = rows[0]?.mode;
  return mode === "solo" ? "solo" : "pplns";
}

interface ModeMaps {
  user: Map<string, AccountingMode>;
  rig: Map<string, AccountingMode>;
}

async function loadModeMaps(
  executor: Executor,
  userIds: Iterable<string>,
  rigIds: Iterable<string>,
): Promise<ModeMaps> {
  const users = [...new Set(userIds)];
  const rigs = [...new Set(rigIds)];
  const conditions = [
    ...(users.length > 0
      ? [and(eq(accountModes.subjectType, "user"), inArray(accountModes.subjectId, users))]
      : []),
    ...(rigs.length > 0
      ? [and(eq(accountModes.subjectType, "rig"), inArray(accountModes.subjectId, rigs))]
      : []),
  ];
  if (conditions.length === 0) return { user: new Map(), rig: new Map() };
  const rows = await executor
    .select({
      subjectType: accountModes.subjectType,
      subjectId: accountModes.subjectId,
      mode: accountModes.mode,
    })
    .from(accountModes)
    .where(or(...conditions));
  const maps: ModeMaps = { user: new Map(), rig: new Map() };
  for (const row of rows) {
    if (row.mode !== "solo" && row.mode !== "pplns") continue;
    if (row.subjectType === "user") maps.user.set(row.subjectId, row.mode);
    if (row.subjectType === "rig") maps.rig.set(row.subjectId, row.mode);
  }
  return maps;
}

function modeFromMaps(maps: ModeMaps, userId: string, rigId: string | null): AccountingMode {
  if (rigId) {
    const rigMode = maps.rig.get(rigId);
    if (rigMode) return rigMode;
  }
  return maps.user.get(userId) ?? "pplns";
}

export async function setMode(
  input: { subjectType: ModeSubjectType; subjectId: string; mode: AccountingMode },
  actor: Actor,
  executor: Executor = db,
): Promise<{ subjectType: ModeSubjectType; subjectId: string; mode: AccountingMode }> {
  if (input.subjectType !== "user" && input.subjectType !== "rig") {
    throw new LedgerValidationError("subjectType must be user or rig");
  }
  if (input.mode !== "solo" && input.mode !== "pplns") {
    throw new LedgerValidationError("mode must be solo or pplns");
  }
  assertText(input.subjectId, "subjectId", 128);
  if (input.subjectType === "user") {
    await assertUserExists(input.subjectId, executor);
  } else {
    await assertRigExists(input.subjectId, executor);
  }
  const now = new Date();
  await executor
    .insert(accountModes)
    .values({
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      mode: input.mode,
      updatedBy: actor.id,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [accountModes.subjectType, accountModes.subjectId],
      set: { mode: input.mode, updatedBy: actor.id, updatedAt: now },
    });
  await recordAudit(executor, actor, "accounting.mode.set", input.subjectType, input.subjectId, {
    mode: input.mode,
  });
  return { subjectType: input.subjectType, subjectId: input.subjectId, mode: input.mode };
}

/**
 * Resolve the effective mode of several rigs owned by one user.
 *
 * One query reads the owner's default and every requested rig override, so a
 * rig listing does not issue a statement per row. Missing rig rows inherit the
 * owner mode; a missing owner row inherits the protocol default (`pplns`).
 */
export async function resolveRigModes(
  userId: string,
  rigIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, AccountingMode>> {
  const uniqueRigIds = [...new Set(rigIds)];
  const modes = new Map<string, AccountingMode>();
  if (uniqueRigIds.length === 0) {
    return modes;
  }

  const rows = await executor
    .select({
      subjectType: accountModes.subjectType,
      subjectId: accountModes.subjectId,
      mode: accountModes.mode,
    })
    .from(accountModes)
    .where(
      or(
        and(eq(accountModes.subjectType, "user"), eq(accountModes.subjectId, userId)),
        and(eq(accountModes.subjectType, "rig"), inArray(accountModes.subjectId, uniqueRigIds)),
      ),
    );

  let defaultMode: AccountingMode = "pplns";
  const rigModes = new Map<string, AccountingMode>();
  for (const row of rows) {
    if (row.mode !== "solo" && row.mode !== "pplns") continue;
    if (row.subjectType === "user" && row.subjectId === userId) {
      defaultMode = row.mode;
    } else if (row.subjectType === "rig") {
      rigModes.set(row.subjectId, row.mode);
    }
  }
  for (const rigId of uniqueRigIds) {
    modes.set(rigId, rigModes.get(rigId) ?? defaultMode);
  }
  return modes;
}

export async function getMode(
  subjectType: ModeSubjectType,
  subjectId: string,
  executor: Executor = db,
): Promise<AccountingMode | null> {
  const rows = await executor
    .select({ mode: accountModes.mode })
    .from(accountModes)
    .where(and(eq(accountModes.subjectType, subjectType), eq(accountModes.subjectId, subjectId)))
    .limit(1);
  const mode = rows[0]?.mode;
  return mode === "solo" || mode === "pplns" ? mode : null;
}

export async function setIdentityBinding(
  input: { identity: string; userId: string; rigId?: string | null },
  actor: Actor,
  executor: Executor = db,
): Promise<{ identity: string; userId: string; rigId: string | null }> {
  assertText(input.identity, "identity", 128);
  assertText(input.userId, "userId", 128);
  await assertUserExists(input.userId, executor);
  if (input.rigId) {
    const rig = await assertRigExists(input.rigId, executor);
    if (rig.userId !== input.userId) {
      throw new LedgerError("rig_not_owned", "the rig does not belong to the bound user");
    }
  }
  const now = new Date();
  await executor
    .insert(identityBindings)
    .values({
      identity: input.identity,
      userId: input.userId,
      rigId: input.rigId ?? null,
      createdBy: actor.id,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: identityBindings.identity,
      set: { userId: input.userId, rigId: input.rigId ?? null, updatedAt: now },
    });
  await recordAudit(executor, actor, "accounting.identity.bind", "identity", input.identity, {
    userId: input.userId,
    rigId: input.rigId ?? null,
  });
  return { identity: input.identity, userId: input.userId, rigId: input.rigId ?? null };
}

export async function removeIdentityBinding(
  identity: string,
  actor: Actor,
  executor: Executor = db,
): Promise<boolean> {
  await executor.delete(identityBindings).where(eq(identityBindings.identity, identity));
  await recordAudit(executor, actor, "accounting.identity.unbind", "identity", identity);
  return true;
}

export interface ConfirmedShareInput {
  shareId: string;
  shift?: number | undefined;
  onchainTick?: number | undefined;
  onchainIndex?: number | undefined;
}

export interface CreditSharesInput {
  workEpoch: number;
  evidence: "onchain" | "epoch_close";
  evidenceRef: string;
  idempotencyKey?: string;
  shares?: ConfirmedShareInput[];
  /**
   * Allow an explicit epoch-close reconciliation to finalize shares the
   * provider accepted but never committed on-chain. Requires
   * `evidence = "epoch_close"` and an explicit per-share list; the worker
   * normally holds those shares in `accepted_uncommitted` with no final
   * verdict. This is an operator assertion, never automatic.
   */
  reconcileUncommitted?: boolean;
}

export interface CreditSharesResult {
  batchId: string;
  workEpoch: number;
  evidence: "onchain" | "epoch_close";
  shareSetHash: string;
  shareCount: number;
  creditedCount: number;
}

interface CandidateShare {
  shareId: string;
  jobId: string;
  userId: string;
  rigId: string | null;
  identity: string;
  workEpoch: number;
  providerReference: string;
  providerScore: bigint;
  shift: number;
  parentScore: bigint | null;
  parentShift: number | null;
  parentDepth: number;
  poolThreshold: bigint;
  onchainTick: number | null;
  onchainIndex: number | null;
  /** Provider-accepted but uncommitted; finalized by the epoch-close call. */
  reconcile: boolean;
}

/**
 * Credit provider-final accepted shares.
 *
 * No credit exists unless the share has a provider-final `accepted` verdict and
 * the caller supplies explicit evidence: either an on-chain commit proof per
 * share (`evidence = 'onchain'`) or an epoch-close reconciliation reference
 * (`evidence = 'epoch_close'`). Pending, retracted, rejected and unresolved
 * shares are not selectable. One credit per share is a unique constraint, and
 * an idempotent replay returns the stored batch instead of crediting twice.
 *
 * With `reconcileUncommitted`, named shares the provider accepted but that
 * never acquired an on-chain commit are finalized `accepted` first, inside the
 * same transaction as the credit. The caller's evidence reference is the
 * operator assertion; the worker's own timeout path still finalizes stale with
 * no credit.
 */
export async function creditConfirmedShares(
  input: CreditSharesInput,
  actor: Actor,
  database: Db = db,
): Promise<CreditSharesResult> {
  assertEpoch(input.workEpoch, "workEpoch");
  if (input.evidence !== "onchain" && input.evidence !== "epoch_close") {
    throw new LedgerValidationError("evidence must be onchain or epoch_close");
  }
  assertText(input.evidenceRef, "evidenceRef", 200);
  const reconcileUncommitted = input.reconcileUncommitted === true;
  if (input.evidence === "onchain" && (!input.shares || input.shares.length === 0)) {
    throw new LedgerValidationError("onchain evidence requires per-share commit proofs");
  }
  if (reconcileUncommitted) {
    if (input.evidence !== "epoch_close") {
      throw new LedgerValidationError(
        "reconcileUncommitted requires epoch-close evidence, not onchain evidence",
      );
    }
    if (!input.shares || input.shares.length === 0) {
      throw new LedgerValidationError(
        "reconcileUncommitted requires an explicit per-share reconciliation list",
      );
    }
  }

  const supplied = new Map<string, ConfirmedShareInput>();
  for (const share of input.shares ?? []) {
    if (!share.shareId) throw new LedgerValidationError("shareId is required");
    if (supplied.has(share.shareId)) {
      throw new LedgerValidationError(`duplicate shareId ${share.shareId}`);
    }
    supplied.set(share.shareId, share);
  }

  // With per-share on-chain proofs or an explicit reconciliation list only the
  // supplied shares can be credited, so the query is narrowed to them. A plain
  // epoch-close batch still reads every provider-final accepted share.
  const narrowed = input.shares !== undefined || reconcileUncommitted;
  const rows = await database
    .select({
      shareId: shares.id,
      shareFinal: shares.final,
      jobId: shares.jobId,
      userId: providerJobIdentities.userId,
      rigId: providerJobIdentities.rigId,
      identity: providerJobIdentities.identity,
      workEpoch: jobs.epoch,
      verdictId: verdicts.id,
      providerReference: verdicts.providerReference,
      verdictScore: verdicts.score,
      verdictShift: verdicts.shift,
      shareScore: shares.score,
      shareShift: shares.shift,
      shareParentScore: shares.parentScore,
      shareParentShift: shares.parentShift,
      mappingParentShift: providerJobIdentities.parentShift,
      poolThreshold: providerJobIdentities.poolThreshold,
      parentDepth: providerJobIdentities.parentDepth,
      submissionState: providerSubmissions.state,
      submissionVerdict: providerSubmissions.providerVerdict,
      submissionReference: providerSubmissions.providerReference,
      submissionScore: providerSubmissions.providerScore,
    })
    .from(shares)
    .innerJoin(jobs, eq(jobs.id, shares.jobId))
    .leftJoin(
      verdicts,
      and(
        eq(verdicts.shareId, shares.id),
        eq(verdicts.stage, "provider"),
        eq(verdicts.status, "accepted"),
        eq(verdicts.final, true),
        eq(
          verdicts.revision,
          sql`(select max(latest.revision) from verdicts latest where latest.share_id = ${shares.id} and latest.stage = 'provider')`,
        ),
      ),
    )
    .innerJoin(providerJobIdentities, eq(providerJobIdentities.jobId, shares.jobId))
    .leftJoin(providerSubmissions, eq(providerSubmissions.shareId, shares.id))
    .where(
      and(
        eq(jobs.epoch, input.workEpoch),
        narrowed ? inArray(shares.id, [...supplied.keys()]) : eq(shares.final, true),
      ),
    )
    .orderBy(asc(shares.receivedAt), asc(shares.id));

  const candidates: CandidateShare[] = [];
  let reconciled = 0;
  for (const row of rows) {
    const proof = supplied.get(row.shareId);
    if (narrowed && !proof) continue;
    const finalAccepted =
      row.shareFinal === true && row.verdictId !== null && row.providerReference !== null;
    const uncommitted =
      reconcileUncommitted &&
      row.shareFinal === false &&
      row.submissionState === ACCEPTED_UNCOMMITTED &&
      row.submissionVerdict === "accepted" &&
      row.submissionReference !== null;
    if (!finalAccepted && !uncommitted) continue;
    const reference = uncommitted ? row.submissionReference : row.providerReference;
    if (reference === null) continue;
    const scoreText = uncommitted
      ? (row.submissionScore ?? row.shareScore)
      : (row.submissionScore ?? row.verdictScore ?? row.shareScore);
    if (scoreText === null) {
      throw new LedgerError(
        "missing_score",
        `accepted share ${row.shareId} has no provider score and cannot be weighted`,
      );
    }
    const score = parseUnits(scoreText, "provider score");
    const shift =
      proof?.shift ?? (uncommitted ? row.shareShift : row.verdictShift) ?? row.shareShift ?? 0;
    const parentScore =
      row.shareParentScore === null ? null : BigInt(row.shareParentScore.toString());
    const parentShift =
      row.shareParentShift === null
        ? row.mappingParentShift === null
          ? null
          : Number(row.mappingParentShift)
        : Number(row.shareParentShift);
    const parentDepth = row.parentDepth === null ? 0 : row.parentDepth;
    const poolThreshold = BigInt(row.poolThreshold.toString());
    if (!Number.isSafeInteger(shift) || shift < 0 || shift > MAX_SHIFT) {
      throw new LedgerValidationError(
        `shift for share ${row.shareId} must be in [0, ${MAX_SHIFT}]`,
      );
    }
    if (input.evidence === "onchain") {
      if (proof?.onchainTick === undefined || proof.onchainIndex === undefined) {
        throw new LedgerValidationError(
          `onchain evidence for share ${row.shareId} requires onchainTick and onchainIndex`,
        );
      }
      if (
        !Number.isSafeInteger(proof.onchainTick) ||
        !Number.isSafeInteger(proof.onchainIndex) ||
        proof.onchainTick < 0 ||
        proof.onchainIndex < 0
      ) {
        throw new LedgerValidationError(`invalid onchain proof for share ${row.shareId}`);
      }
    }
    if (uncommitted) reconciled += 1;
    candidates.push({
      shareId: row.shareId,
      jobId: row.jobId,
      userId: row.userId,
      rigId: row.rigId,
      identity: row.identity,
      workEpoch: row.workEpoch,
      providerReference: reference,
      providerScore: score,
      shift,
      parentScore,
      parentShift,
      parentDepth,
      poolThreshold,
      onchainTick: proof?.onchainTick ?? null,
      onchainIndex: proof?.onchainIndex ?? null,
      reconcile: uncommitted,
    });
  }

  if (input.shares !== undefined) {
    const found = new Set(candidates.map((candidate) => candidate.shareId));
    for (const shareId of supplied.keys()) {
      if (!found.has(shareId)) {
        throw new LedgerError(
          "share_not_final",
          `share ${shareId} is not a provider-accepted share for epoch ${input.workEpoch}`,
        );
      }
    }
  }
  if (candidates.length === 0) {
    throw new LedgerError("no_final_shares", "no provider-final accepted shares to credit");
  }

  const setHash = hashCanonical(
    candidates
      .map((candidate) => ({
        shareId: candidate.shareId,
        userId: candidate.userId,
        identity: candidate.identity,
        providerReference: candidate.providerReference,
        score: candidate.providerScore.toString(10),
        shift: candidate.shift,
        parentScore: candidate.parentScore?.toString(10) ?? null,
        parentShift: candidate.parentShift,
        parentDepth: candidate.parentDepth,
        poolThreshold: candidate.poolThreshold.toString(10),
        formula: WEIGHT_FORMULA_V2,
      }))
      .sort((left, right) => (left.shareId < right.shareId ? -1 : 1)),
  );
  const idempotencyKey =
    input.idempotencyKey ??
    hashCanonical({
      kind: "share_credits",
      workEpoch: input.workEpoch,
      evidence: input.evidence,
      evidenceRef: input.evidenceRef,
      shareSetHash: setHash,
    });

  return await database.transaction(async (tx) => {
    const prior = await tx
      .select()
      .from(shareCreditBatches)
      .where(
        or(
          eq(shareCreditBatches.idempotencyKey, idempotencyKey),
          and(
            eq(shareCreditBatches.workEpoch, input.workEpoch),
            eq(shareCreditBatches.evidence, input.evidence),
            eq(shareCreditBatches.evidenceRef, input.evidenceRef),
          ),
        ),
      )
      .limit(1);
    const batch = prior[0];
    if (batch) {
      if (batch.shareSetHash !== setHash) {
        throw new LedgerError(
          "evidence_conflict",
          "this evidence reference was already used for a different share set",
        );
      }
      return {
        batchId: batch.id,
        workEpoch: batch.workEpoch,
        evidence: batch.evidence as "onchain" | "epoch_close",
        shareSetHash: batch.shareSetHash,
        shareCount: batch.shareCount,
        creditedCount: batch.creditedCount,
      };
    }

    // Epoch-close reconciliation is the only path that may finalize a share
    // without an on-chain commit. It is transactional with the credit below so
    // a crash can never leave an accepted verdict with no credit row.
    const now = new Date();
    for (const candidate of candidates) {
      if (!candidate.reconcile) continue;
      const locked = await tx
        .select({ final: shares.final, status: shares.status })
        .from(shares)
        .where(eq(shares.id, candidate.shareId))
        .limit(1)
        .for("update");
      const share = locked[0];
      if (!share) {
        throw new LedgerError(
          "share_not_final",
          `share ${candidate.shareId} does not exist for epoch ${input.workEpoch}`,
        );
      }
      if (share.final && share.status !== "accepted") {
        throw new LedgerError(
          "share_not_final",
          `share ${candidate.shareId} is already final ${share.status}; reconcile it out of band`,
        );
      }
      if (!share.final) {
        const { weight } = shareWeightV2({
          score: candidate.providerScore,
          shift: candidate.shift,
          poolThreshold: candidate.poolThreshold,
          parentScore: candidate.parentScore,
          parentShift: candidate.parentShift,
          parentDepth: candidate.parentDepth,
        });
        await tx
          .insert(verdicts)
          .values({
            shareId: candidate.shareId,
            stage: "provider",
            status: "accepted",
            final: true,
            score: candidate.providerScore.toString(10),
            shift: candidate.shift,
            credit: weight.toString(10),
            providerStatus: "accepted",
            providerReference: candidate.providerReference,
            duplicate: false,
            revision: 1,
          })
          .onConflictDoNothing();
        await tx
          .update(shares)
          .set({ status: "accepted", final: true })
          .where(and(eq(shares.id, candidate.shareId), eq(shares.final, false)));
        await tx
          .update(providerSubmissions)
          .set({
            state: "accepted",
            providerStatus: "accepted",
            providerVerdict: "epoch_close_reconciled",
            providerScore: candidate.providerScore.toString(10),
            finalizedAt: now,
            lockedUntil: null,
            nextAttemptAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(providerSubmissions.shareId, candidate.shareId),
              eq(providerSubmissions.state, ACCEPTED_UNCOMMITTED),
            ),
          );
      }
      const accepted = await tx
        .select({ id: verdicts.id })
        .from(verdicts)
        .where(
          and(
            eq(verdicts.shareId, candidate.shareId),
            eq(verdicts.stage, "provider"),
            eq(verdicts.status, "accepted"),
            eq(verdicts.final, true),
          ),
        )
        .limit(1);
      if (!accepted[0]) {
        throw new LedgerError(
          "share_not_final",
          `share ${candidate.shareId} has no provider-final accepted verdict to reconcile`,
        );
      }
    }

    const modeMaps = await loadModeMaps(
      tx,
      candidates.map((candidate) => candidate.userId),
      candidates.flatMap((candidate) => (candidate.rigId === null ? [] : [candidate.rigId])),
    );
    let credited = 0;
    // One insert per batch (bounded by the protocol parameter limit) instead of
    // a statement per share.
    for (let start = 0; start < candidates.length; start += 500) {
      const chunk = candidates.slice(start, start + 500);
      const inserted = await tx
        .insert(shareCredits)
        .values(
          chunk.map((candidate) => ({
            shareId: candidate.shareId,
            jobId: candidate.jobId,
            userId: candidate.userId,
            rigId: candidate.rigId,
            identity: candidate.identity,
            mode: modeFromMaps(modeMaps, candidate.userId, candidate.rigId),
            workEpoch: candidate.workEpoch,
            providerReference: candidate.providerReference,
            providerScore: candidate.providerScore.toString(10),
            providerShift: candidate.shift,
            weight: shareWeightV2({
              score: candidate.providerScore,
              shift: candidate.shift,
              poolThreshold: candidate.poolThreshold,
              parentScore: candidate.parentScore,
              parentShift: candidate.parentShift,
              parentDepth: candidate.parentDepth,
            }).weight.toString(10),
            formula: WEIGHT_FORMULA_V2,
            weightDetails: shareWeightV2({
              score: candidate.providerScore,
              shift: candidate.shift,
              poolThreshold: candidate.poolThreshold,
              parentScore: candidate.parentScore,
              parentShift: candidate.parentShift,
              parentDepth: candidate.parentDepth,
            }).breakdown,
            evidence: input.evidence,
            evidenceRef: input.evidenceRef,
            onchainTick: candidate.onchainTick,
            onchainIndex: candidate.onchainIndex,
          })),
        )
        .onConflictDoNothing({ target: shareCredits.shareId })
        .returning({ id: shareCredits.id });
      credited += inserted.length;
    }

    let insertedBatch: typeof shareCreditBatches.$inferSelect | undefined;
    try {
      const rows = await tx
        .insert(shareCreditBatches)
        .values({
          workEpoch: input.workEpoch,
          evidence: input.evidence,
          evidenceRef: input.evidenceRef,
          idempotencyKey,
          shareSetHash: setHash,
          shareCount: candidates.length,
          creditedCount: credited,
          createdBy: actor.id,
        })
        .returning();
      insertedBatch = rows[0];
    } catch (error) {
      if (
        uniqueViolation(error, "share_credit_batches_idempotency_unique") ||
        uniqueViolation(error, "share_credit_batches_evidence_unique")
      ) {
        throw new LedgerError(
          "evidence_conflict",
          "a concurrent credit batch already claimed this evidence",
        );
      }
      throw error;
    }
    if (!insertedBatch) throw new Error("share credit batch insert returned no row");

    await recordAudit(tx, actor, "accounting.shares.credit", "epoch", String(input.workEpoch), {
      evidence: input.evidence,
      evidenceRef: input.evidenceRef,
      shareCount: candidates.length,
      creditedCount: credited,
      reconciled,
      shareSetHash: setHash,
    });

    return {
      batchId: insertedBatch.id,
      workEpoch: insertedBatch.workEpoch,
      evidence: insertedBatch.evidence as "onchain" | "epoch_close",
      shareSetHash: insertedBatch.shareSetHash,
      shareCount: insertedBatch.shareCount,
      creditedCount: insertedBatch.creditedCount,
    };
  });
}

export interface ImportSettlementInput {
  revenueEpoch: number;
  workEpoch: number;
  scope: "identity" | "epoch";
  identity?: string;
  amount: bigint | string;
  source: string;
  reference: string;
  feeBps?: number;
  windowEpochs?: number;
  idempotencyKey?: string;
}

export interface SettlementView {
  id: string;
  revenueEpoch: number;
  workEpoch: number;
  scope: "identity" | "epoch";
  identity: string;
  amount: bigint;
  feeBps: number;
  source: string;
  reference: string;
  status: "recorded" | "distributed";
  ledgerTxnId: string;
}

/**
 * Import externally sourced revenue and recognize it in the ledger.
 *
 * There is no way to read earnings from the provider API. The operator must
 * supply a statement `source` and `reference`; this function never infers a
 * balance delta as revenue and never invents an amount. Import is idempotent
 * per (revenue epoch, identity) and per idempotency key; a conflicting amount
 * for an already imported line is refused.
 */
export async function importSettlement(
  input: ImportSettlementInput,
  actor: Actor,
  database: Db = db,
): Promise<SettlementView> {
  assertEpoch(input.revenueEpoch, "revenueEpoch");
  assertEpoch(input.workEpoch, "workEpoch");
  if (input.revenueEpoch !== input.workEpoch + 1) {
    throw new LedgerValidationError("revenueEpoch must be exactly workEpoch + 1");
  }
  const amount = parseUnits(input.amount, "amount");
  if (amount <= 0n) throw new LedgerValidationError("amount must be positive");
  if (input.scope !== "identity" && input.scope !== "epoch") {
    throw new LedgerValidationError("scope must be identity or epoch");
  }
  const identity = input.scope === "identity" ? (input.identity ?? "").trim() : "";
  if (input.scope === "identity") {
    assertText(identity, "identity", 128);
  }
  assertText(input.source, "source", 200);
  assertText(input.reference, "reference", 200);
  const feeBps = input.feeBps ?? TREASURY_FEE_BPS;
  if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new LedgerValidationError("feeBps must be an integer in [0, 10000]");
  }
  const windowEpochs = input.windowEpochs ?? 1;
  if (!Number.isSafeInteger(windowEpochs) || windowEpochs < 1 || windowEpochs > 64) {
    throw new LedgerValidationError("windowEpochs must be an integer in [1, 64]");
  }
  const idempotencyKey =
    input.idempotencyKey ??
    hashCanonical({
      kind: "settlement",
      revenueEpoch: input.revenueEpoch,
      workEpoch: input.workEpoch,
      scope: input.scope,
      identity,
      amount: amount.toString(10),
      source: input.source,
      reference: input.reference,
    });
  const evidenceHash = hashCanonical({
    revenueEpoch: input.revenueEpoch,
    workEpoch: input.workEpoch,
    scope: input.scope,
    identity,
    amount: amount.toString(10),
    source: input.source,
    reference: input.reference,
    feeBps,
  });

  return await database.transaction(async (tx) => {
    const windowRows = await tx
      .select()
      .from(ledgerEpochWindows)
      .where(eq(ledgerEpochWindows.revenueEpoch, input.revenueEpoch))
      .limit(1)
      .for("update");
    const window = windowRows[0];
    if (window) {
      if (window.workEpoch !== input.workEpoch) {
        throw new LedgerError(
          "epoch_conflict",
          `revenue epoch ${input.revenueEpoch} is already bound to work epoch ${window.workEpoch}`,
        );
      }
      if (window.feeBps !== feeBps) {
        throw new LedgerError("epoch_conflict", "feeBps is frozen for the revenue epoch");
      }
      if (window.windowEpochs !== windowEpochs) {
        throw new LedgerError("epoch_conflict", "windowEpochs is frozen for the revenue epoch");
      }
      if (window.status === "settled") {
        throw new LedgerError("epoch_settled", "the revenue epoch is already distributed");
      }
    } else {
      await tx.insert(ledgerEpochWindows).values({
        revenueEpoch: input.revenueEpoch,
        workEpoch: input.workEpoch,
        windowEpochs,
        feeBps,
        status: "open",
        config: {
          weightFormula: WEIGHT_FORMULA_V2,
          windowWidth: "8760",
          maxShift: MAX_SHIFT,
        },
      });
    }

    const otherScope = await tx
      .select({ scope: revenueSettlements.scope })
      .from(revenueSettlements)
      .where(
        and(
          eq(revenueSettlements.revenueEpoch, input.revenueEpoch),
          sql`${revenueSettlements.scope} <> ${input.scope}`,
        ),
      )
      .limit(1);
    if (otherScope.length > 0) {
      throw new LedgerError(
        "scope_mixed",
        "identity-scope and epoch-scope settlements cannot be mixed in one revenue epoch",
      );
    }

    const existingRows = await tx
      .select()
      .from(revenueSettlements)
      .where(
        or(
          eq(revenueSettlements.idempotencyKey, idempotencyKey),
          and(
            eq(revenueSettlements.revenueEpoch, input.revenueEpoch),
            eq(revenueSettlements.identity, identity),
          ),
        ),
      )
      .limit(1);
    const existing = existingRows[0];
    if (existing) {
      if (existing.evidenceHash !== evidenceHash) {
        throw new LedgerError(
          "settlement_conflict",
          "a different amount or reference was already imported for this settlement",
        );
      }
      return {
        id: existing.id,
        revenueEpoch: existing.revenueEpoch,
        workEpoch: existing.workEpoch,
        scope: existing.scope as "identity" | "epoch",
        identity: existing.identity,
        amount: BigInt(existing.amount),
        feeBps: existing.feeBps,
        source: existing.source,
        reference: existing.reference,
        status: existing.status as "recorded" | "distributed",
        ledgerTxnId: existing.ledgerTxnId ?? "",
      };
    }

    const insertedRows = await tx
      .insert(revenueSettlements)
      .values({
        revenueEpoch: input.revenueEpoch,
        workEpoch: input.workEpoch,
        scope: input.scope,
        identity,
        amount: amount.toString(10),
        feeBps,
        source: input.source,
        reference: input.reference,
        evidenceHash,
        idempotencyKey,
        status: "recorded",
        importedBy: actor.id,
      })
      .returning();
    const settlement = insertedRows[0];
    if (!settlement) throw new Error("settlement insert returned no row");

    const posted = await postTransactionTx(tx, {
      kind: "revenue",
      idempotencyKey: `revenue:${settlement.id}`,
      epoch: input.revenueEpoch,
      refType: "revenue_settlement",
      refId: settlement.id,
      memo: `external settlement ${input.source}/${input.reference}`,
      lines: [
        { account: "asset:provider-receivable", debit: amount },
        { account: `income:epoch:${input.revenueEpoch}`, credit: amount },
      ],
    });
    await tx
      .update(revenueSettlements)
      .set({ ledgerTxnId: posted.id })
      .where(eq(revenueSettlements.id, settlement.id));
    await recordAudit(
      tx,
      actor,
      "accounting.settlement.import",
      "revenue_epoch",
      String(input.revenueEpoch),
      {
        settlementId: settlement.id,
        scope: input.scope,
        identity,
        amount: amount.toString(10),
        source: input.source,
        reference: input.reference,
      },
    );

    return {
      id: settlement.id,
      revenueEpoch: settlement.revenueEpoch,
      workEpoch: settlement.workEpoch,
      scope: settlement.scope as "identity" | "epoch",
      identity: settlement.identity,
      amount,
      feeBps: settlement.feeBps,
      source: settlement.source,
      reference: settlement.reference,
      status: "recorded" as const,
      ledgerTxnId: posted.id,
    };
  });
}

function applyFee(gross: bigint, feeBps: number): { fee: bigint; net: bigint } {
  const fee = (gross * BigInt(feeBps)) / 10_000n;
  return { fee, net: gross - fee };
}

/**
 * Distribute one revenue epoch from imported settlements and frozen credits.
 *
 * - Solo: each identity-scope settlement whose identity is bound to a solo
 *   subject credits that subject's payable.
 * - PPLNS: identity-scope settlements for unbound or PPLNS subjects, plus an
 *   epoch-scope total, are pooled and split by frozen weights with
 *   largest-remainder rounding.
 * - Zero-weight or unmapped pool revenue goes to `equity:treasury`; it is
 *   never silently dropped.
 *
 * The distribution transaction is idempotent per revenue epoch. Once settled,
 * the weights hash is frozen; a changed credit set aborts instead of paying
 * twice.
 */
export async function distributeEpoch(
  revenueEpoch: number,
  actor: Actor,
  database: Db = db,
): Promise<DistributionResult> {
  assertEpoch(revenueEpoch, "revenueEpoch");
  return await database.transaction(async (tx) => {
    const windowRows = await tx
      .select()
      .from(ledgerEpochWindows)
      .where(eq(ledgerEpochWindows.revenueEpoch, revenueEpoch))
      .limit(1)
      .for("update");
    const window = windowRows[0];
    if (!window) {
      throw new LedgerError("epoch_not_found", "revenue epoch has no accounting window");
    }

    const settlements = await tx
      .select()
      .from(revenueSettlements)
      .where(eq(revenueSettlements.revenueEpoch, revenueEpoch))
      .orderBy(asc(revenueSettlements.identity));
    if (settlements.length === 0) {
      throw new LedgerError("no_settlement", "revenue epoch has no imported settlement");
    }
    if (window.status === "settled") {
      const txnRows = await tx
        .select({ id: ledgerTransactions.id })
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.idempotencyKey, `distribution:${revenueEpoch}`))
        .limit(1);
      const txn = txnRows[0]?.id;
      if (!txn) {
        throw new LedgerError(
          "epoch_settled",
          "epoch is settled but has no distribution transaction",
        );
      }
      const allocations = await tx
        .select()
        .from(epochAllocations)
        .where(eq(epochAllocations.revenueEpoch, revenueEpoch))
        .orderBy(asc(epochAllocations.userId));
      let gross = 0n;
      for (const settlement of settlements) gross += BigInt(settlement.amount);
      let fee = 0n;
      for (const settlement of settlements) {
        fee += applyFee(BigInt(settlement.amount), window.feeBps).fee;
      }
      const net = gross - fee;
      let allocated = 0n;
      const mapped = allocations.map((row) => {
        allocated += BigInt(row.netAmount);
        return {
          userId: row.userId,
          mode: row.mode as AccountingMode,
          weight: BigInt(row.weight),
          grossAmount: BigInt(row.grossAmount),
          feeAmount: BigInt(row.feeAmount),
          netAmount: BigInt(row.netAmount),
        };
      });
      return {
        revenueEpoch,
        workEpoch: window.workEpoch,
        gross,
        fee,
        net,
        unallocated: net - allocated,
        weightsHash: window.weightsHash ?? "",
        ledgerTxnId: txn,
        allocations: mapped,
      };
    }

    const scope = settlements[0]?.scope;
    for (const settlement of settlements) {
      if (settlement.scope !== scope) {
        throw new LedgerError("scope_mixed", "settlements mix identity and epoch scope");
      }
    }

    const firstWorkEpoch = window.workEpoch - window.windowEpochs + 1;
    const credits = await tx
      .select({
        shareId: shareCredits.shareId,
        userId: shareCredits.userId,
        mode: shareCredits.mode,
        workEpoch: shareCredits.workEpoch,
        weight: shareCredits.weight,
      })
      .from(shareCredits)
      .where(
        and(
          eq(shareCredits.status, "final"),
          gte(shareCredits.workEpoch, firstWorkEpoch),
          sql`${shareCredits.workEpoch} <= ${window.workEpoch}`,
        ),
      )
      .orderBy(asc(shareCredits.shareId));
    const weightsHash = hashCanonical(
      credits.map((credit) => ({
        shareId: credit.shareId,
        userId: credit.userId,
        mode: credit.mode,
        workEpoch: credit.workEpoch,
        weight: credit.weight,
      })),
    );
    if (window.weightsHash !== null && window.weightsHash !== weightsHash) {
      throw new LedgerError(
        "weights_changed",
        "the credit set changed after the epoch weights were frozen",
      );
    }

    const creditsWeightByUser = new Map<string, bigint>();
    const pplnsWeights = new Map<string, bigint>();
    for (const credit of credits) {
      const weight = BigInt(credit.weight);
      creditsWeightByUser.set(
        credit.userId,
        (creditsWeightByUser.get(credit.userId) ?? 0n) + weight,
      );
      if (credit.mode !== "pplns") continue;
      pplnsWeights.set(credit.userId, (pplnsWeights.get(credit.userId) ?? 0n) + weight);
    }

    const identityRows = settlements
      .map((settlement) => settlement.identity)
      .filter((identity) => identity.length > 0);
    const bindings =
      identityRows.length === 0
        ? []
        : await tx
            .select()
            .from(identityBindings)
            .where(inArray(identityBindings.identity, identityRows));
    const bindingByIdentity = new Map(bindings.map((binding) => [binding.identity, binding]));
    const modeMaps = await loadModeMaps(
      tx,
      bindings.map((binding) => binding.userId),
      bindings.flatMap((binding) => (binding.rigId === null ? [] : [binding.rigId])),
    );

    const soloAmounts = new Map<string, { gross: bigint; fee: bigint; net: bigint }>();
    let totalGross = 0n;
    let totalFee = 0n;
    let poolNet = 0n;
    const poolWeights = new Map<string, bigint>();

    for (const settlement of settlements) {
      const gross = BigInt(settlement.amount);
      const { fee, net } = applyFee(gross, window.feeBps);
      totalGross += gross;
      totalFee += fee;
      const binding =
        settlement.scope === "identity" ? bindingByIdentity.get(settlement.identity) : undefined;
      const soloUser =
        binding && modeFromMaps(modeMaps, binding.userId, binding.rigId) === "solo"
          ? binding.userId
          : null;
      if (soloUser === null) {
        poolNet += net;
      } else {
        const current = soloAmounts.get(soloUser) ?? { gross: 0n, fee: 0n, net: 0n };
        current.gross += gross;
        current.fee += fee;
        current.net += net;
        soloAmounts.set(soloUser, current);
      }
    }

    for (const [userId, weight] of pplnsWeights) {
      poolWeights.set(userId, weight);
    }
    const pplnsAllocation = distributeProportional(poolNet, poolWeights);
    const pplnsTotal = [...pplnsAllocation.values()].reduce((sum, value) => sum + value, 0n);
    const unallocated = poolNet - pplnsTotal;

    const allocations: DistributionAllocation[] = [];
    const combined = new Map<string, { soloNet: bigint; poolNet: bigint }>();
    for (const [userId, amount] of soloAmounts) {
      const current = combined.get(userId) ?? { soloNet: 0n, poolNet: 0n };
      current.soloNet += amount.net;
      combined.set(userId, current);
    }
    for (const [userId, amount] of pplnsAllocation) {
      const current = combined.get(userId) ?? { soloNet: 0n, poolNet: 0n };
      current.poolNet += amount;
      combined.set(userId, current);
    }
    for (const [userId, value] of combined) {
      const solo = soloAmounts.get(userId);
      const mode: AccountingMode = solo ? "solo" : "pplns";
      const weight = creditsWeightByUser.get(userId) ?? 0n;
      const netAmount = value.soloNet + value.poolNet;
      const grossAmount = solo ? solo.gross : netAmount;
      const feeAmount = solo ? solo.fee : 0n;
      if (netAmount > 0n || weight > 0n) {
        allocations.push({ userId, mode, weight, grossAmount, feeAmount, netAmount });
      }
    }

    const allocatedNet = allocations.reduce((sum, allocation) => sum + allocation.netAmount, 0n);
    if (allocatedNet + totalFee + unallocated !== totalGross) {
      throw new LedgerError("distribution_mismatch", "distribution does not conserve revenue");
    }

    const incomeBalance = await accountBalance(`income:epoch:${revenueEpoch}`, tx);
    if (incomeBalance !== totalGross) {
      throw new LedgerError(
        "balance_mismatch",
        `recognized revenue ${formatUnits(incomeBalance)} does not match imported settlements ${formatUnits(totalGross)}`,
      );
    }

    const lines = [
      { account: `income:epoch:${revenueEpoch}`, debit: totalGross },
      ...allocations
        .filter((allocation) => allocation.netAmount > 0n)
        .map((allocation) => ({
          account: `liability:miner:${allocation.userId}:payable`,
          credit: allocation.netAmount,
        })),
      ...(totalFee > 0n ? [{ account: "income:fee", credit: totalFee }] : []),
      ...(unallocated > 0n ? [{ account: "equity:treasury", credit: unallocated }] : []),
    ];

    const posted = await postTransactionTx(tx, {
      kind: "distribution",
      idempotencyKey: `distribution:${revenueEpoch}`,
      epoch: revenueEpoch,
      refType: "revenue_epoch",
      refId: String(revenueEpoch),
      memo: `epoch ${revenueEpoch} distribution`,
      lines,
    });

    // Allocations are inserted in batches; a large epoch can have one row per
    // participant and a statement per row dominated the transaction.
    for (let start = 0; start < allocations.length; start += 500) {
      const chunk = allocations.slice(start, start + 500);
      await tx
        .insert(epochAllocations)
        .values(
          chunk.map((allocation) => ({
            revenueEpoch,
            workEpoch: window.workEpoch,
            userId: allocation.userId,
            mode: allocation.mode,
            weight: allocation.weight.toString(10),
            grossAmount: allocation.grossAmount.toString(10),
            feeAmount: allocation.feeAmount.toString(10),
            netAmount: allocation.netAmount.toString(10),
            ledgerTxnId: posted.id,
          })),
        )
        .onConflictDoNothing({
          target: [epochAllocations.revenueEpoch, epochAllocations.userId],
        });
    }
    await tx
      .update(revenueSettlements)
      .set({ status: "distributed" })
      .where(eq(revenueSettlements.revenueEpoch, revenueEpoch));
    await tx
      .update(ledgerEpochWindows)
      .set({
        status: "settled",
        weightsHash,
        frozenAt: window.frozenAt ?? new Date(),
        settledAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(ledgerEpochWindows.revenueEpoch, revenueEpoch));
    await recordAudit(
      tx,
      actor,
      "accounting.epoch.distribute",
      "revenue_epoch",
      String(revenueEpoch),
      {
        ledgerTxnId: posted.id,
        gross: totalGross.toString(10),
        fee: totalFee.toString(10),
        unallocated: unallocated.toString(10),
        weightsHash,
      },
    );

    return {
      revenueEpoch,
      workEpoch: window.workEpoch,
      gross: totalGross,
      fee: totalFee,
      net: totalGross - totalFee,
      unallocated,
      weightsHash,
      ledgerTxnId: posted.id,
      allocations,
    };
  });
}

export async function userBalance(
  userId: string,
  executor: Executor = db,
): Promise<{ available: bigint; reserved: bigint; paid: bigint; currency: "QU" }> {
  const available = await accountBalance(`liability:miner:${userId}:payable`, executor);
  // Sum in Postgres instead of transferring every payout row for the user on
  // each balance read. The user prefix of the payout index serves the filter.
  const rows = await executor
    .select({
      reserved: sql<string>`coalesce(sum(${payoutRequests.amount}) filter (where ${inArray(
        payoutRequests.status,
        ["requested", "approved"],
      )}), 0)::text`,
      paid: sql<string>`coalesce(sum(${payoutRequests.amount}) filter (where ${payoutRequests.status} = 'paid'), 0)::text`,
    })
    .from(payoutRequests)
    .where(eq(payoutRequests.userId, userId));
  const row = rows[0];
  return {
    available,
    reserved: BigInt(row?.reserved ?? "0"),
    paid: BigInt(row?.paid ?? "0"),
    currency: "QU",
  };
}

export async function userCreditSummary(
  userId: string,
  workEpoch: number,
  executor: Executor = db,
): Promise<UserCreditSummary> {
  const rows = await executor
    .select({
      mode: shareCredits.mode,
      weight: shareCredits.weight,
      identity: shareCredits.identity,
    })
    .from(shareCredits)
    .where(
      and(
        eq(shareCredits.userId, userId),
        eq(shareCredits.workEpoch, workEpoch),
        eq(shareCredits.status, "final"),
      ),
    );
  let weight = 0n;
  const modes = new Set<string>();
  const identities = new Set<string>();
  for (const row of rows) {
    weight += BigInt(row.weight);
    modes.add(row.mode);
    identities.add(row.identity);
  }
  const mode: UserCreditSummary["mode"] =
    modes.size === 0
      ? "pplns"
      : modes.size === 1
        ? (modes.values().next().value as AccountingMode)
        : "mixed";
  return {
    workEpoch,
    mode,
    shares: rows.length,
    weight,
    identities: [...identities].sort(),
  };
}

export async function listUserCredits(
  userId: string,
  options: { workEpoch?: number; limit?: number } = {},
  executor: Executor = db,
): Promise<ShareCreditView[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const conditions = [eq(shareCredits.userId, userId), eq(shareCredits.status, "final")];
  if (options.workEpoch !== undefined)
    conditions.push(eq(shareCredits.workEpoch, options.workEpoch));
  const rows = await executor
    .select()
    .from(shareCredits)
    .where(and(...conditions))
    .orderBy(desc(shareCredits.createdAt))
    .limit(limit);
  return rows.map((row) => ({
    shareId: row.shareId,
    userId: row.userId,
    identity: row.identity,
    mode: row.mode as AccountingMode,
    workEpoch: row.workEpoch,
    providerScore: BigInt(row.providerScore),
    providerShift: row.providerShift,
    weight: BigInt(row.weight),
    formula: row.formula,
    weightDetails: row.weightDetails,
    evidence: row.evidence as "onchain" | "epoch_close",
    onchainTick: row.onchainTick,
    onchainIndex: row.onchainIndex,
    createdAt: row.createdAt,
  }));
}

export interface UserAllocationView extends DistributionAllocation {
  revenueEpoch: number;
  workEpoch: number;
  ledgerTxnId: string;
}

export async function listUserAllocations(
  userId: string,
  executor: Executor = db,
): Promise<UserAllocationView[]> {
  const rows = await executor
    .select()
    .from(epochAllocations)
    .where(eq(epochAllocations.userId, userId))
    .orderBy(desc(epochAllocations.revenueEpoch));
  return rows.map((row) => ({
    userId: row.userId,
    mode: row.mode as AccountingMode,
    weight: BigInt(row.weight),
    grossAmount: BigInt(row.grossAmount),
    feeAmount: BigInt(row.feeAmount),
    netAmount: BigInt(row.netAmount),
    revenueEpoch: row.revenueEpoch,
    workEpoch: row.workEpoch,
    ledgerTxnId: row.ledgerTxnId,
  }));
}

export async function setPayoutDestination(
  userId: string,
  address: string,
  actor: Actor,
  executor: Executor = db,
): Promise<{ address: string; status: "unverified" | "verified" }> {
  if (!isValidQubicAddress(address)) {
    throw new LedgerValidationError("address is not a valid 60-character Qubic identity");
  }
  const now = new Date();
  await executor
    .insert(payoutDestinations)
    .values({ userId, address, status: "unverified", updatedAt: now })
    .onConflictDoUpdate({
      target: payoutDestinations.userId,
      set: {
        address,
        status: "unverified",
        verifiedBy: null,
        verifiedAt: null,
        updatedAt: now,
      },
    });
  await recordAudit(executor, actor, "payout.destination.set", "user", userId);
  return { address, status: "unverified" };
}

export async function verifyPayoutDestination(
  userId: string,
  actor: Actor,
  executor: Executor = db,
): Promise<{ address: string; status: "verified" }> {
  const rows = await executor
    .select()
    .from(payoutDestinations)
    .where(eq(payoutDestinations.userId, userId))
    .limit(1);
  const destination = rows[0];
  if (!destination) {
    throw new LedgerError("destination_missing", "the user has no payout destination");
  }
  if (!isValidQubicAddress(destination.address)) {
    throw new LedgerError("destination_invalid", "the payout address is not a Qubic identity");
  }
  await executor
    .update(payoutDestinations)
    .set({
      status: "verified",
      verifiedBy: actor.id,
      verifiedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(payoutDestinations.userId, userId));
  await recordAudit(executor, actor, "payout.destination.verify", "user", userId, {
    address: destination.address,
  });
  return { address: destination.address, status: "verified" };
}

function toPayoutView(row: typeof payoutRequests.$inferSelect): PayoutView {
  return {
    id: row.id,
    userId: row.userId,
    amount: BigInt(row.amount),
    address: row.address,
    status: row.status as PayoutView["status"],
    txReference: row.txReference,
    requestedAt: row.requestedAt,
    approvedAt: row.approvedAt,
    paidAt: row.paidAt,
    cancelledAt: row.cancelledAt,
  };
}

export interface CreatePayoutInput {
  userId: string;
  amount: bigint | string;
  idempotencyKey: string;
  actor: Actor;
}

/**
 * Request a withdrawal. Funds are reserved in the ledger (payable -> payout
 * reserve) before the request row exists, and the transaction refuses to overdraw
 * the miner's payable. The destination must already be verified; changing it
 * resets verification and cannot be combined with a withdrawal.
 */
export async function createPayoutRequest(
  input: CreatePayoutInput,
  database: Db = db,
): Promise<{ payout: PayoutView; created: boolean }> {
  const amount = parseUnits(input.amount, "amount");
  if (amount <= 0n) throw new LedgerValidationError("amount must be positive");
  assertText(input.idempotencyKey, "Idempotency-Key", 100);

  return await database.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`payout:${input.userId}`})::bigint)`,
    );
    const existingRows = await tx
      .select()
      .from(payoutRequests)
      .where(
        and(
          eq(payoutRequests.userId, input.userId),
          eq(payoutRequests.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1);
    const existing = existingRows[0];
    if (existing) {
      if (BigInt(existing.amount) !== amount) {
        throw new LedgerError(
          "idempotency_conflict",
          "this idempotency key was used for a different amount",
        );
      }
      return { payout: toPayoutView(existing), created: false };
    }

    const destinationRows = await tx
      .select()
      .from(payoutDestinations)
      .where(
        and(eq(payoutDestinations.userId, input.userId), eq(payoutDestinations.status, "verified")),
      )
      .limit(1);
    const destination = destinationRows[0];
    if (!destination) {
      throw new LedgerError(
        "destination_unverified",
        "a verified payout destination is required before withdrawing",
      );
    }
    if (!isValidQubicAddress(destination.address)) {
      throw new LedgerError(
        "destination_invalid",
        "the verified payout address is not a Qubic identity",
      );
    }

    const available = await accountBalance(`liability:miner:${input.userId}:payable`, tx);
    if (available < amount) {
      throw new LedgerError(
        "insufficient_funds",
        `requested ${formatUnits(amount)} but only ${formatUnits(available)} is available`,
      );
    }

    const id = uuidv7();
    const reserve = await postTransactionTx(tx, {
      kind: "payout_reserve",
      idempotencyKey: `payout:reserve:${id}`,
      refType: "payout",
      refId: id,
      memo: `payout request ${id}`,
      lines: [
        { account: `liability:miner:${input.userId}:payable`, debit: amount },
        { account: `liability:payout:${id}`, credit: amount },
      ],
    });

    const insertedRows = await tx
      .insert(payoutRequests)
      .values({
        id,
        userId: input.userId,
        amount: amount.toString(10),
        address: destination.address,
        status: "requested",
        idempotencyKey: input.idempotencyKey,
        reserveTxnId: reserve.id,
      })
      .returning();
    const payout = insertedRows[0];
    if (!payout) throw new Error("payout insert returned no row");
    await recordAudit(tx, input.actor, "payout.request", "payout", payout.id, {
      amount: amount.toString(10),
      address: payout.address,
    });
    return { payout: toPayoutView(payout), created: true };
  });
}

async function lockPayout(
  tx: Executor,
  payoutId: string,
): Promise<typeof payoutRequests.$inferSelect> {
  const rows = await tx
    .select()
    .from(payoutRequests)
    .where(eq(payoutRequests.id, payoutId))
    .limit(1)
    .for("update");
  const payout = rows[0];
  if (!payout) throw new LedgerError("payout_not_found", "payout request does not exist");
  return payout;
}

export async function approvePayout(
  payoutId: string,
  actor: Actor,
  database: Db = db,
): Promise<PayoutView> {
  return await database.transaction(async (tx) => {
    const payout = await lockPayout(tx, payoutId);
    if (payout.status === "approved" || payout.status === "paid") {
      return toPayoutView(payout);
    }
    if (payout.status === "cancelled") {
      throw new LedgerError("payout_cancelled", "a cancelled payout cannot be approved");
    }
    const rows = await tx
      .update(payoutRequests)
      .set({
        status: "approved",
        approvedBy: actor.id,
        approvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(payoutRequests.id, payoutId))
      .returning();
    await recordAudit(tx, actor, "payout.approve", "payout", payoutId, {
      amount: payout.amount,
    });
    const updated = rows[0];
    if (!updated) throw new Error("payout approval returned no row");
    return toPayoutView(updated);
  });
}

export async function cancelPayout(
  payoutId: string,
  actor: Actor,
  database: Db = db,
): Promise<PayoutView> {
  return await database.transaction(async (tx) => {
    const payout = await lockPayout(tx, payoutId);
    if (payout.status === "cancelled") {
      return toPayoutView(payout);
    }
    if (payout.status === "paid") {
      throw new LedgerError("payout_paid", "a paid payout cannot be cancelled");
    }
    await postTransactionTx(tx, {
      kind: "payout_release",
      idempotencyKey: `payout:release:${payoutId}`,
      refType: "payout",
      refId: payoutId,
      memo: `payout cancellation ${payoutId}`,
      lines: [
        { account: `liability:payout:${payoutId}`, debit: BigInt(payout.amount) },
        { account: `liability:miner:${payout.userId}:payable`, credit: BigInt(payout.amount) },
      ],
    });
    const rows = await tx
      .update(payoutRequests)
      .set({
        status: "cancelled",
        cancelledBy: actor.id,
        cancelledAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(payoutRequests.id, payoutId))
      .returning();
    await recordAudit(tx, actor, "payout.cancel", "payout", payoutId, { amount: payout.amount });
    const updated = rows[0];
    if (!updated) throw new Error("payout cancellation returned no row");
    return toPayoutView(updated);
  });
}

const TX_REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{7,127}$/;

/**
 * Mark a payout paid after an external signer/settlement transferred the funds.
 *
 * There is no provider transfer endpoint. This records the out-of-band
 * transaction reference and extinguishes the reserved liability against the
 * recognized receivable. An empty reference is rejected, and the ledger guard
 * refuses to claim more paid funds than have been recognized.
 */
export async function markPayoutPaid(
  payoutId: string,
  txReference: string,
  actor: Actor,
  database: Db = db,
): Promise<PayoutView> {
  if (!TX_REFERENCE_PATTERN.test(txReference)) {
    throw new LedgerValidationError(
      "txReference must be 8..128 characters of [A-Za-z0-9:._-] starting alphanumeric",
    );
  }
  return await database.transaction(async (tx) => {
    const payout = await lockPayout(tx, payoutId);
    if (payout.status === "paid") {
      if (payout.txReference !== txReference) {
        throw new LedgerError("payout_paid", "payout is already paid with a different reference");
      }
      return toPayoutView(payout);
    }
    if (payout.status === "cancelled") {
      throw new LedgerError("payout_cancelled", "a cancelled payout cannot be paid");
    }
    if (payout.status !== "approved") {
      throw new LedgerError("payout_not_approved", "a payout must be approved before it is paid");
    }
    const settled = await postTransactionTx(tx, {
      kind: "payout_paid",
      idempotencyKey: `payout:paid:${payoutId}`,
      refType: "payout",
      refId: payoutId,
      memo: `external payout ${txReference}`,
      lines: [
        { account: `liability:payout:${payoutId}`, debit: BigInt(payout.amount) },
        { account: "asset:provider-receivable", credit: BigInt(payout.amount) },
      ],
    });
    const rows = await tx
      .update(payoutRequests)
      .set({
        status: "paid",
        txReference,
        settleTxnId: settled.id,
        paidBy: actor.id,
        paidAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(payoutRequests.id, payoutId))
      .returning();
    await recordAudit(tx, actor, "payout.paid", "payout", payoutId, {
      amount: payout.amount,
      txReference,
    });
    const updated = rows[0];
    if (!updated) throw new Error("payout settlement returned no row");
    return toPayoutView(updated);
  });
}

export async function listUserPayouts(
  userId: string,
  executor: Executor = db,
): Promise<PayoutView[]> {
  const rows = await executor
    .select()
    .from(payoutRequests)
    .where(eq(payoutRequests.userId, userId))
    .orderBy(desc(payoutRequests.createdAt))
    .limit(200);
  return rows.map(toPayoutView);
}

export async function listPayouts(
  options: { status?: string; limit?: number } = {},
  executor: Executor = db,
): Promise<PayoutView[]> {
  const conditions = options.status ? [eq(payoutRequests.status, options.status)] : [];
  const rows = await executor
    .select()
    .from(payoutRequests)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(payoutRequests.createdAt))
    .limit(Math.min(Math.max(options.limit ?? 100, 1), 500));
  return rows.map(toPayoutView);
}

export async function getPayout(
  payoutId: string,
  executor: Executor = db,
): Promise<PayoutView | null> {
  const rows = await executor
    .select()
    .from(payoutRequests)
    .where(eq(payoutRequests.id, payoutId))
    .limit(1);
  const row = rows[0];
  return row ? toPayoutView(row) : null;
}

export async function getPayoutDestination(
  userId: string,
  executor: Executor = db,
): Promise<{ address: string; status: "unverified" | "verified" } | null> {
  const rows = await executor
    .select({ address: payoutDestinations.address, status: payoutDestinations.status })
    .from(payoutDestinations)
    .where(eq(payoutDestinations.userId, userId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return { address: row.address, status: row.status as "unverified" | "verified" };
}

export async function getEpochWindow(
  revenueEpoch: number,
  executor: Executor = db,
): Promise<typeof ledgerEpochWindows.$inferSelect | null> {
  const rows = await executor
    .select()
    .from(ledgerEpochWindows)
    .where(eq(ledgerEpochWindows.revenueEpoch, revenueEpoch))
    .limit(1);
  return rows[0] ?? null;
}

export async function listSettlements(
  revenueEpoch: number,
  executor: Executor = db,
): Promise<SettlementView[]> {
  const rows = await executor
    .select()
    .from(revenueSettlements)
    .where(eq(revenueSettlements.revenueEpoch, revenueEpoch))
    .orderBy(asc(revenueSettlements.identity));
  return rows.map((row) => ({
    id: row.id,
    revenueEpoch: row.revenueEpoch,
    workEpoch: row.workEpoch,
    scope: row.scope as "identity" | "epoch",
    identity: row.identity,
    amount: BigInt(row.amount),
    feeBps: row.feeBps,
    source: row.source,
    reference: row.reference,
    status: row.status as "recorded" | "distributed",
    ledgerTxnId: row.ledgerTxnId ?? "",
  }));
}

export async function listEpochAllocations(
  revenueEpoch: number,
  executor: Executor = db,
): Promise<DistributionAllocation[]> {
  const rows = await executor
    .select()
    .from(epochAllocations)
    .where(eq(epochAllocations.revenueEpoch, revenueEpoch))
    .orderBy(asc(epochAllocations.userId));
  return rows.map((row) => ({
    userId: row.userId,
    mode: row.mode as AccountingMode,
    weight: BigInt(row.weight),
    grossAmount: BigInt(row.grossAmount),
    feeAmount: BigInt(row.feeAmount),
    netAmount: BigInt(row.netAmount),
  }));
}

export async function listAuditEvents(
  options: { limit?: number; action?: string } = {},
  executor: Executor = db,
): Promise<Array<typeof ledgerAuditEvents.$inferSelect>> {
  const conditions = options.action ? [eq(ledgerAuditEvents.action, options.action)] : [];
  return await executor
    .select()
    .from(ledgerAuditEvents)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(ledgerAuditEvents.createdAt))
    .limit(Math.min(Math.max(options.limit ?? 100, 1), 500));
}

// Re-exported for callers that need the low-level invariants.
export { LedgerError, LedgerValidationError };
