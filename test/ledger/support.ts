import { createHash } from "node:crypto";
import { inArray, or } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { db } from "../../src/db/client.ts";
import { user } from "../../src/db/schema.ts";
import { providerJobIdentities, providerSubmissions } from "../../src/jobs/schema.ts";
import {
  epochAllocations,
  identityBindings,
  ledgerAccounts,
  ledgerAuditEvents,
  ledgerEntries,
  ledgerEpochWindows,
  ledgerTransactions,
  payoutDestinations,
  payoutRequests,
  revenueSettlements,
  shareCreditBatches,
  shareCredits,
} from "../../src/ledger/schema.ts";
import { jobs, shares, verdicts } from "../../src/mining/schema.ts";

export function bytes(length: number, fill = 7): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

export function uniqueEpochBase(): number {
  return 2_000_000 + Math.floor(Math.random() * 1_000_000);
}

export interface SeedShareInput {
  userId: string;
  identity: string;
  rigId?: string;
  epoch: number;
  score: bigint | number;
  shift?: number;
  verdictStatus?: "accepted" | "pending" | "rejected" | "stale";
  verdictFinal?: boolean;
  providerScore?: bigint | number | null;
  /**
   * Seed the worker's `accepted_uncommitted` state instead: provider-accepted,
   * no provider-stage verdict yet, share non-final. Used by epoch-close
   * reconciliation tests.
   */
  uncommitted?: boolean;
}

export interface SeededShare {
  shareId: string;
  jobId: string;
  providerReference: string;
}

/** Insert one durable job + share + provider verdict for ledger tests. */
export async function seedShare(input: SeedShareInput): Promise<SeededShare> {
  const jobId = `ledger-job-${uuidv7()}`;
  const shareId = uuidv7();
  const providerReference = `dedup-${shareId}`;
  const solutionHash = new Uint8Array(createHash("sha256").update(shareId).digest());
  const now = new Date();
  const uncommitted = input.uncommitted === true;
  const status = uncommitted ? "pending" : (input.verdictStatus ?? "accepted");
  const final = uncommitted ? false : (input.verdictFinal ?? status === "accepted");
  const score = BigInt(input.score);
  const providerScore = input.providerScore === undefined ? score : input.providerScore;

  await db.insert(jobs).values({
    id: jobId,
    userId: input.userId,
    epoch: input.epoch,
    issuedAt: now,
    deadlineAt: new Date(now.getTime() + 120_000),
    anchorTick: input.epoch * 10,
    anchorDigest: bytes(32, 1),
    seed: bytes(32, 2),
    parentTick: 0,
    parentIndex: 4_294_967_295,
    parentScore: "4294967295",
    parentShift: 0,
    parentAnn: bytes(64, 3),
    annSha256: bytes(32, 4),
    taskTopologyHash: bytes(32, 5),
    taskDataHash: bytes(32, 6),
    artifactUrl: "https://pool.test/v1/tasks/test",
    artifactSha256: bytes(32, 7),
    artifactSize: 1024,
    thresholdPool: "8760",
    thresholdNetwork: "8760",
    nonceMin: "0",
    nonceMax: "18446744073709551615",
    algorithmId: "bpp9000",
    algorithmVersion: "1",
    epochPhase: "mining",
    epochStartsAt: now,
    epochEndsAt: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
    payloadHash: bytes(32, 8),
  });

  await db.insert(shares).values({
    id: shareId,
    jobId,
    userId: input.userId,
    clientShareId: uuidv7(),
    nonce: "1",
    solution: bytes(32, 9),
    solutionHash,
    score: score.toString(10),
    shift: input.shift ?? 0,
    status,
    final,
    receivedAt: now,
  });

  if (!uncommitted) {
    await db.insert(verdicts).values({
      shareId,
      stage: "provider",
      status: status === "stale" ? "rejected" : status,
      final,
      score: score.toString(10),
      shift: input.shift ?? 0,
      credit: status === "accepted" && final ? score.toString(10) : null,
      providerStatus: status,
      providerReference,
      duplicate: false,
      revision: 1,
    });
  }

  await db.insert(providerJobIdentities).values({
    jobId,
    identity: input.identity,
    epoch: input.epoch,
    rigId: input.rigId ?? `ledger-rig-${uuidv7()}`,
    userId: input.userId,
    anchorTick: input.epoch * 10,
    poolThreshold: "8760",
  });

  await db.insert(providerSubmissions).values({
    shareId,
    jobId,
    identity: input.identity,
    epoch: input.epoch,
    solutionHash,
    idempotencyKey: `ledger-submit-${shareId}`,
    state: uncommitted ? "accepted_uncommitted" : status === "accepted" ? "accepted" : status,
    providerStatus: uncommitted ? "scored" : status,
    providerVerdict: uncommitted ? "accepted" : status,
    providerReference,
    providerScore: providerScore === null ? null : providerScore.toString(10),
    attempts: uncommitted ? 1 : 0,
    submittedAt: uncommitted ? now : null,
    nextAttemptAt: uncommitted ? now : null,
    finalizedAt: uncommitted ? null : now,
  });

  return { shareId, jobId, providerReference };
}

export interface CleanupScope {
  userIds: string[];
  epochs: number[];
}

/**
 * Remove ledger test rows without truncating the shared tables. Entries are
 * removed before transactions because of the restrictive foreign keys.
 */
export async function cleanupLedgerData(scope: CleanupScope): Promise<void> {
  const { userIds, epochs } = scope;
  if (userIds.length === 0 && epochs.length === 0) return;

  const settlements =
    epochs.length === 0
      ? []
      : await db
          .select({ id: revenueSettlements.id, revenueEpoch: revenueSettlements.revenueEpoch })
          .from(revenueSettlements)
          .where(
            or(
              inArray(revenueSettlements.revenueEpoch, epochs),
              inArray(revenueSettlements.workEpoch, epochs),
            ),
          );
  const settlementIds = settlements.map((row) => row.id);
  const revenueEpochs = [...new Set([...epochs, ...settlements.map((row) => row.revenueEpoch)])];

  const payouts =
    userIds.length === 0
      ? []
      : await db
          .select({ id: payoutRequests.id })
          .from(payoutRequests)
          .where(inArray(payoutRequests.userId, userIds));
  const payoutIds = payouts.map((row) => row.id);

  const sharesRows =
    userIds.length === 0
      ? []
      : await db.select({ id: shares.id }).from(shares).where(inArray(shares.userId, userIds));
  const shareIds = sharesRows.map((row) => row.id);

  const conditions = [];
  if (revenueEpochs.length > 0) {
    conditions.push(inArray(ledgerTransactions.epoch, revenueEpochs));
  }
  if (settlementIds.length > 0) conditions.push(inArray(ledgerTransactions.refId, settlementIds));
  if (payoutIds.length > 0) conditions.push(inArray(ledgerTransactions.refId, payoutIds));
  if (userIds.length > 0) conditions.push(inArray(ledgerTransactions.refId, userIds));
  const txnRows =
    conditions.length === 0
      ? []
      : await db
          .select({ id: ledgerTransactions.id })
          .from(ledgerTransactions)
          .where(conditions.length === 1 ? conditions[0] : or(...conditions));
  const txnIds = txnRows.map((row) => row.id);

  if (txnIds.length > 0) {
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.txnId, txnIds));
  }
  if (revenueEpochs.length > 0) {
    await db.delete(epochAllocations).where(inArray(epochAllocations.revenueEpoch, revenueEpochs));
  }
  if (revenueEpochs.length > 0) {
    await db
      .delete(revenueSettlements)
      .where(
        or(
          inArray(revenueSettlements.revenueEpoch, revenueEpochs),
          inArray(revenueSettlements.workEpoch, epochs),
        ),
      );
    await db
      .delete(ledgerEpochWindows)
      .where(inArray(ledgerEpochWindows.revenueEpoch, revenueEpochs));
    await db.delete(shareCreditBatches).where(inArray(shareCreditBatches.workEpoch, epochs));
  }
  if (userIds.length > 0) {
    await db.delete(payoutRequests).where(inArray(payoutRequests.userId, userIds));
    await db.delete(payoutDestinations).where(inArray(payoutDestinations.userId, userIds));
    await db.delete(shareCredits).where(inArray(shareCredits.userId, userIds));
    await db.delete(identityBindings).where(inArray(identityBindings.userId, userIds));
  }
  if (shareIds.length > 0) {
    await db.delete(shareCredits).where(inArray(shareCredits.shareId, shareIds));
  }
  if (txnIds.length > 0) {
    await db.delete(ledgerTransactions).where(inArray(ledgerTransactions.id, txnIds));
  }

  const auditConditions = [];
  if (userIds.length > 0) {
    auditConditions.push(inArray(ledgerAuditEvents.actorId, userIds));
    auditConditions.push(inArray(ledgerAuditEvents.targetId, userIds));
  }
  if (revenueEpochs.length > 0) {
    auditConditions.push(
      inArray(
        ledgerAuditEvents.targetId,
        revenueEpochs.map((epoch) => String(epoch)),
      ),
    );
  }
  if (auditConditions.length > 0) {
    await db
      .delete(ledgerAuditEvents)
      .where(auditConditions.length === 1 ? auditConditions[0] : or(...auditConditions));
  }

  const accountCodes: string[] = [];
  for (const userId of userIds) {
    accountCodes.push(`liability:miner:${userId}:payable`);
  }
  for (const payoutId of payoutIds) {
    accountCodes.push(`liability:payout:${payoutId}`);
  }
  for (const epoch of revenueEpochs) {
    accountCodes.push(`income:epoch:${epoch}`);
  }
  if (accountCodes.length > 0) {
    await db.delete(ledgerAccounts).where(inArray(ledgerAccounts.code, accountCodes));
  }

  if (shareIds.length > 0) {
    await db.delete(providerSubmissions).where(inArray(providerSubmissions.shareId, shareIds));
    await db.delete(verdicts).where(inArray(verdicts.shareId, shareIds));
  }
  if (userIds.length > 0) {
    await db.delete(providerJobIdentities).where(inArray(providerJobIdentities.userId, userIds));
    await db.delete(shares).where(inArray(shares.userId, userIds));
    await db.delete(jobs).where(inArray(jobs.userId, userIds));
  }
}

export async function deleteSharesFor(shareIds: string[]): Promise<void> {
  if (shareIds.length === 0) return;
  await db.delete(providerSubmissions).where(inArray(providerSubmissions.shareId, shareIds));
  await db.delete(verdicts).where(inArray(verdicts.shareId, shareIds));
  await db.delete(shares).where(inArray(shares.id, shareIds));
}

/** Insert a minimal better-auth user row for service-level ledger tests. */
export async function createLedgerUser(): Promise<string> {
  const suffix = uuidv7().replaceAll("-", "");
  const id = `ledger-user-${suffix}`;
  const username = `ledger_${suffix.slice(0, 20)}`;
  await db.insert(user).values({
    id,
    name: username,
    email: `${username}@id.glyph-pool.invalid`,
    username,
    displayUsername: username,
  });
  return id;
}

export async function deleteLedgerUsers(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  await db.delete(user).where(inArray(user.id, userIds));
}
