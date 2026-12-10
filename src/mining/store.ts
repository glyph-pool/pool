import { and, asc, desc, eq, gt, gte, inArray, or } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { db } from "../db/client.ts";
import { bytesToHex, sha256 } from "./hash.ts";
import { assertServableJob, jobPayloadHash, miningJobFromPayload } from "./job.ts";
import { type JobRow, jobs, type ShareRow, shares, type VerdictRow, verdicts } from "./schema.ts";
import type { EpochState, MiningJob } from "./types.ts";

export type ShareStatus = "pending" | "accepted" | "rejected" | "stale";
export type VerdictStatus = "accepted" | "rejected" | "stale";
export type VerdictStage = "pool" | "provider";

export interface StoredJob {
  job: MiningJob;
  userId: string;
  epoch: EpochState;
  payloadHash: string;
  cancelledAt: Date | null;
  cancelReason: string | null;
}

export interface StoredVerdict {
  id: string;
  stage: VerdictStage;
  status: VerdictStatus;
  final: boolean;
  reasonCode: string | null;
  score: bigint | null;
  shift: number | null;
  credit: bigint | null;
  providerStatus: string | null;
  providerReference: string | null;
  duplicate: boolean;
  revision: number;
  createdAt: Date;
}

export interface StoredShare {
  id: string;
  jobId: string;
  userId: string;
  clientShareId: string;
  nonce: bigint;
  solution: Uint8Array;
  solutionHash: Uint8Array;
  score: bigint | null;
  shift: number | null;
  parentScore: bigint | null;
  parentShift: number | null;
  status: ShareStatus;
  final: boolean;
  receivedAt: Date;
  verdicts: StoredVerdict[];
}

export interface RecordShareVerdict {
  status: VerdictStatus;
  final: boolean;
  reasonCode?: string;
  score?: bigint;
  /** Child shift; persisted so credit never depends on a re-score. */
  shift?: number;
  /** Parent rating on the child's task data, for audit and re-validation. */
  parentScore?: bigint;
  parentShift?: number;
}

export interface RecordShareInput {
  userId: string;
  jobId: string;
  clientShareId: string;
  nonce: bigint;
  solution: Uint8Array;
  receivedAt: Date;
  verdict: RecordShareVerdict;
}

export interface CreditSnapshot {
  epoch: number;
  acceptedShares: number;
  creditedScore: bigint;
  pendingScore: bigint;
  /** Sum of shifts on final credited shares. */
  creditedShift: number;
}

/** Keyset cursor over `(verdict.created_at, verdict.id)`, both increasing. */
export interface VerdictCursor {
  createdAt: Date;
  id: string;
}

export interface FinalVerdictRecord {
  clientShareId: string;
  verdict: StoredVerdict;
}

/** Durable access used by the session gateway. Implemented on Postgres here. */
export interface MiningStore {
  saveJob(job: MiningJob, userId: string, epoch: EpochState): Promise<void>;
  getJob(userId: string, jobId: string): Promise<StoredJob | null>;
  findShareByClientId(userId: string, clientShareId: string): Promise<StoredShare | null>;
  findShareBySolution(jobId: string, solutionHash: Uint8Array): Promise<StoredShare | null>;
  recordShare(input: RecordShareInput): Promise<StoredShare>;
  replayVerdicts(userId: string, since: Date, limit: number): Promise<StoredShare[]>;
  /**
   * Provider-final verdicts created after `cursor`, oldest first. The gateway
   * polls this to push final outcomes to live sessions without an in-process
   * registry, so a verdict written by another worker is never missed.
   */
  finalVerdictsSince(
    userId: string,
    cursor: VerdictCursor,
    limit: number,
  ): Promise<FinalVerdictRecord[]>;
  creditSnapshot(userId: string, epoch: number): Promise<CreditSnapshot>;
}

function mapJob(row: JobRow): StoredJob {
  return {
    job: miningJobFromPayload({
      jobId: row.id,
      epoch: row.epoch,
      issuedAt: row.issuedAt.getTime(),
      deadline: row.deadlineAt.getTime(),
      anchor: { tick: row.anchorTick, digest: row.anchorDigest },
      seed: row.seed,
      parent: {
        tick: row.parentTick,
        index: row.parentIndex,
        score: row.parentScore,
        shift: row.parentShift,
        ann: row.parentAnn,
      },
      task: {
        topologyHash: row.taskTopologyHash,
        dataHash: row.taskDataHash,
        artifactUrl: row.artifactUrl,
        artifactSha256: row.artifactSha256,
        sizeBytes: row.artifactSize,
      },
      thresholds: { pool: row.thresholdPool, network: row.thresholdNetwork },
      nonce: { min: row.nonceMin, max: row.nonceMax },
      algorithm: {
        id: row.algorithmId as "bpp9000",
        version: row.algorithmVersion,
      },
    }),
    userId: row.userId,
    epoch: {
      epoch: row.epoch,
      phase: row.epochPhase as EpochState["phase"],
      startsAt: row.epochStartsAt.getTime(),
      endsAt: row.epochEndsAt.getTime(),
    },
    payloadHash: bytesToHex(row.payloadHash),
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
  };
}

function mapVerdict(row: VerdictRow): StoredVerdict {
  return {
    id: row.id,
    stage: row.stage as VerdictStage,
    status: row.status as VerdictStatus,
    final: row.final,
    reasonCode: row.reasonCode,
    score: row.score === null ? null : BigInt(row.score),
    shift: row.shift,
    credit: row.credit === null ? null : BigInt(row.credit),
    providerStatus: row.providerStatus,
    providerReference: row.providerReference,
    duplicate: row.duplicate,
    revision: row.revision,
    createdAt: row.createdAt,
  };
}

function mapShare(row: ShareRow, shareVerdicts: VerdictRow[]): StoredShare {
  return {
    id: row.id,
    jobId: row.jobId,
    userId: row.userId,
    clientShareId: row.clientShareId,
    nonce: BigInt(row.nonce),
    solution: row.solution,
    solutionHash: row.solutionHash,
    score: row.score === null ? null : BigInt(row.score),
    shift: row.shift,
    parentScore: row.parentScore === null ? null : BigInt(row.parentScore),
    parentShift: row.parentShift,
    status: row.status as ShareStatus,
    final: row.final,
    receivedAt: row.receivedAt,
    verdicts: shareVerdicts.map(mapVerdict),
  };
}

async function loadVerdictsFor(shareIds: string[]): Promise<VerdictRow[]> {
  if (shareIds.length === 0) return [];
  return await db
    .select()
    .from(verdicts)
    .where(inArray(verdicts.shareId, shareIds))
    .orderBy(asc(verdicts.createdAt), asc(verdicts.revision));
}

async function loadShare(row: ShareRow): Promise<StoredShare> {
  return mapShare(row, await loadVerdictsFor([row.id]));
}

export class PostgresMiningStore implements MiningStore {
  async saveJob(job: MiningJob, userId: string, epoch: EpochState): Promise<void> {
    assertServableJob(job);
    const payloadHash = jobPayloadHash(job);

    await db
      .insert(jobs)
      .values({
        id: job.jobId,
        userId,
        epoch: job.epoch,
        issuedAt: new Date(job.issuedAt),
        deadlineAt: new Date(job.deadline),
        anchorTick: job.anchor.tick,
        anchorDigest: job.anchor.digest,
        seed: job.seed,
        parentTick: job.parent.tick,
        parentIndex: job.parent.index,
        parentScore: job.parent.score.toString(),
        parentShift: job.parent.shift,
        parentAnn: job.parent.ann,
        annSha256: sha256(job.parent.ann),
        taskTopologyHash: job.task.topologyHash,
        taskDataHash: job.task.dataHash,
        artifactUrl: job.task.artifactUrl,
        artifactSha256: job.task.artifactSha256,
        artifactSize: job.task.sizeBytes,
        thresholdPool: job.thresholds.pool.toString(),
        thresholdNetwork: job.thresholds.network.toString(),
        nonceMin: job.nonce.min.toString(),
        nonceMax: job.nonce.max.toString(),
        algorithmId: job.algorithm.id,
        algorithmVersion: job.algorithm.version,
        epochPhase: epoch.phase,
        epochStartsAt: new Date(epoch.startsAt),
        epochEndsAt: new Date(epoch.endsAt),
        payloadHash: Buffer.from(payloadHash, "hex"),
      })
      .onConflictDoNothing({ target: jobs.id });

    const rows = await db.select().from(jobs).where(eq(jobs.id, job.jobId)).limit(1);
    const row = rows[0];
    if (!row) {
      throw new Error(`job ${job.jobId} was not persisted`);
    }
    if (row.userId !== userId || bytesToHex(row.payloadHash) !== payloadHash) {
      throw new Error(`job ${job.jobId} was re-issued with different content`);
    }
  }

  async getJob(userId: string, jobId: string): Promise<StoredJob | null> {
    const rows = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId)))
      .limit(1);
    const row = rows[0];
    return row ? mapJob(row) : null;
  }

  async findShareByClientId(userId: string, clientShareId: string): Promise<StoredShare | null> {
    const rows = await db
      .select()
      .from(shares)
      .where(and(eq(shares.userId, userId), eq(shares.clientShareId, clientShareId)))
      .limit(1);
    const row = rows[0];
    return row ? loadShare(row) : null;
  }

  async findShareBySolution(jobId: string, solutionHash: Uint8Array): Promise<StoredShare | null> {
    const rows = await db
      .select()
      .from(shares)
      .where(and(eq(shares.jobId, jobId), eq(shares.solutionHash, solutionHash)))
      .limit(1);
    const row = rows[0];
    return row ? loadShare(row) : null;
  }

  async recordShare(input: RecordShareInput): Promise<StoredShare> {
    const solutionHash = sha256(input.solution);
    const status: ShareStatus = input.verdict.final ? input.verdict.status : "pending";

    return await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(shares)
        .values({
          id: uuidv7(),
          jobId: input.jobId,
          userId: input.userId,
          clientShareId: input.clientShareId,
          nonce: input.nonce.toString(),
          solution: input.solution,
          solutionHash,
          score: input.verdict.score === undefined ? null : input.verdict.score.toString(),
          shift: input.verdict.shift ?? null,
          parentScore:
            input.verdict.parentScore === undefined ? null : input.verdict.parentScore.toString(),
          parentShift: input.verdict.parentShift ?? null,
          status,
          final: input.verdict.final,
          receivedAt: input.receivedAt,
        })
        .returning();
      const shareRow = inserted[0];
      if (!shareRow) {
        throw new Error("share insert returned no row");
      }

      const insertedVerdicts = await tx
        .insert(verdicts)
        .values({
          shareId: shareRow.id,
          stage: "pool",
          status: input.verdict.status,
          final: input.verdict.final,
          reasonCode: input.verdict.reasonCode ?? null,
          score: input.verdict.score === undefined ? null : input.verdict.score.toString(),
          shift: input.verdict.shift ?? null,
          duplicate: false,
          revision: 1,
        })
        .returning();
      const verdictRow = insertedVerdicts[0];
      if (!verdictRow) {
        throw new Error("verdict insert returned no row");
      }

      return mapShare(shareRow, [verdictRow]);
    });
  }

  async replayVerdicts(userId: string, since: Date, limit: number): Promise<StoredShare[]> {
    // The cap keeps the newest verdicts, then they are delivered oldest first so
    // a miner observes the same order in which the shares were decided.
    const rows = await db
      .select()
      .from(shares)
      .where(
        and(eq(shares.userId, userId), or(gte(shares.receivedAt, since), eq(shares.final, false))),
      )
      .orderBy(desc(shares.receivedAt))
      .limit(limit);
    if (rows.length === 0) return [];
    rows.reverse();

    const allVerdicts = await loadVerdictsFor(rows.map((row) => row.id));
    const byShare = new Map<string, VerdictRow[]>();
    for (const verdict of allVerdicts) {
      const list = byShare.get(verdict.shareId) ?? [];
      list.push(verdict);
      byShare.set(verdict.shareId, list);
    }
    return rows.map((row) => mapShare(row, byShare.get(row.id) ?? []));
  }

  async finalVerdictsSince(
    userId: string,
    cursor: VerdictCursor,
    limit: number,
  ): Promise<FinalVerdictRecord[]> {
    const rows = await db
      .select({ clientShareId: shares.clientShareId, verdict: verdicts })
      .from(verdicts)
      .innerJoin(shares, eq(shares.id, verdicts.shareId))
      .where(
        and(
          eq(shares.userId, userId),
          eq(verdicts.stage, "provider"),
          eq(verdicts.final, true),
          or(
            gt(verdicts.createdAt, cursor.createdAt),
            and(eq(verdicts.createdAt, cursor.createdAt), gt(verdicts.id, cursor.id)),
          ),
        ),
      )
      .orderBy(asc(verdicts.createdAt), asc(verdicts.id))
      .limit(limit);

    return rows.map((row) => ({
      clientShareId: row.clientShareId,
      verdict: mapVerdict(row.verdict),
    }));
  }

  async creditSnapshot(userId: string, epoch: number): Promise<CreditSnapshot> {
    const rows = await db
      .select({
        shareId: verdicts.shareId,
        stage: verdicts.stage,
        status: verdicts.status,
        final: verdicts.final,
        credit: verdicts.credit,
        shift: verdicts.shift,
        revision: verdicts.revision,
      })
      .from(verdicts)
      .innerJoin(shares, eq(verdicts.shareId, shares.id))
      .innerJoin(jobs, eq(shares.jobId, jobs.id))
      .where(and(eq(shares.userId, userId), eq(jobs.epoch, epoch)));

    // Revisions are append-only; only the newest verdict per share and stage is
    // authoritative, so a corrected verdict is never double-counted.
    const latest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const key = `${row.shareId}:${row.stage}`;
      const current = latest.get(key);
      if (current === undefined || row.revision > current.revision) {
        latest.set(key, row);
      }
    }

    let acceptedShares = 0;
    let creditedScore = 0n;
    let creditedShift = 0;
    const pendingScore = 0n;
    for (const row of latest.values()) {
      if (row.final && row.stage === "provider" && row.status === "accepted") {
        acceptedShares += 1;
        creditedScore += BigInt(row.credit ?? "0");
        creditedShift += row.shift ?? 0;
      }
      // Provisional pool acceptance carries no credit. Its score is an error
      // count, not a weight, so it is never summed into credit. Pending credit
      // is published only once the provider mapping supplies it.
    }

    return { epoch, acceptedShares, creditedScore, pendingScore, creditedShift };
  }
}

export const miningStore = new PostgresMiningStore();
