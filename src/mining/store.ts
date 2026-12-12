import { and, asc, desc, eq, gt, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { type Db, db } from "../db/client.ts";
import { rigTelemetry } from "../jobs/schema.ts";
import type { HashrateDevice, MinerDetailsPayload } from "../protocol/messages.ts";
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
  /** Set when a successor replaced this job; old-job shares are accepted until grace. */
  supersededAt: Date | null;
  graceUntil: Date | null;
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

interface CreditAggregateRow extends Record<string, unknown> {
  accepted_shares: number | string;
  credited_score: string | null;
  credited_shift: number | string | null;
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

/** Latest GPP/1 hashrate snapshot reported by a rig lane. */
export interface RigTelemetryInput {
  rigId: string;
  /** Server-assigned GPU slot for the reporting session. */
  lane: number;
  sessionId?: string | null;
  epoch: number;
  sampledAt: Date;
  windowMs: number;
  hashesPerSecond: string;
  devices: readonly HashrateDevice[];
  details?: MinerDetailsPayload | undefined;
  backend?: string | undefined;
  threads?: number | undefined;
  jobId?: string | undefined;
  shares?: { submitted: number; accepted: number; rejected: number } | undefined;
  state?: string | undefined;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
}

export interface FinalVerdictRecord {
  clientShareId: string;
  verdict: StoredVerdict;
}

/** Durable access used by the session gateway. Implemented on Postgres here. */
export interface MiningStore {
  saveJob(job: MiningJob, userId: string, epoch: EpochState): Promise<void>;
  /**
   * `now` lets the gateway use its own clock for grace expiry; when absent the
   * store cancels a job whose grace already lapsed at read time.
   */
  getJob(userId: string, jobId: string, now?: number): Promise<StoredJob | null>;
  /** Durably retire a job the pool will no longer accept shares for. */
  cancelJob(
    userId: string,
    jobId: string,
    reason: "expired" | "epoch_closed" | "draining",
    at?: number,
  ): Promise<void>;
  /** Mark a replaced job; `graceUntil` stays whatever the provider set. */
  markSuperseded(userId: string, jobId: string, at?: number): Promise<void>;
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
  saveTelemetry(input: RigTelemetryInput): Promise<void>;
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
        // Retention nulls the ANN after its retention window; such a job is
        // never served or reused, but a still-valid share may be processed.
        ann: row.parentAnn ?? new Uint8Array(0),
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
    supersededAt: row.supersededAt,
    graceUntil: row.graceUntil,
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

async function loadVerdictsFor(database: Db, shareIds: string[]): Promise<VerdictRow[]> {
  if (shareIds.length === 0) return [];
  return await database
    .select()
    .from(verdicts)
    .where(inArray(verdicts.shareId, shareIds))
    .orderBy(asc(verdicts.createdAt), asc(verdicts.revision));
}

async function loadShare(database: Db, row: ShareRow): Promise<StoredShare> {
  return mapShare(row, await loadVerdictsFor(database, [row.id]));
}

export class PostgresMiningStore implements MiningStore {
  readonly #database: Db;

  /** Tests inject a separate handle so statement counts are observable. */
  constructor(database: Db = db) {
    this.#database = database;
  }

  async saveJob(job: MiningJob, userId: string, epoch: EpochState): Promise<void> {
    assertServableJob(job);
    const payloadHash = jobPayloadHash(job);

    const inserted = await this.#database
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
      .onConflictDoNothing({ target: jobs.id })
      .returning({ userId: jobs.userId, payloadHash: jobs.payloadHash });

    // The insert already proves persistence in the normal path. Only an id
    // conflict (a repeated job id) needs a read-back to compare content.
    const row =
      inserted[0] ??
      (
        await this.#database
          .select({ userId: jobs.userId, payloadHash: jobs.payloadHash })
          .from(jobs)
          .where(eq(jobs.id, job.jobId))
          .limit(1)
      )[0];
    if (!row) {
      throw new Error(`job ${job.jobId} was not persisted`);
    }
    if (row.userId !== userId || bytesToHex(row.payloadHash) !== payloadHash) {
      throw new Error(`job ${job.jobId} was re-issued with different content`);
    }
  }

  async getJob(userId: string, jobId: string, now?: number): Promise<StoredJob | null> {
    const at = now ?? Date.now();
    const rows = await this.#database
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    // A superseded job accepts shares only through its grace window. Once the
    // window lapses, cancel it here so processShare reports the normal reason
    // instead of relying on a later provider refresh.
    if (row.cancelledAt === null && row.graceUntil !== null && row.graceUntil.getTime() < at) {
      const cancelReason = row.deadlineAt.getTime() <= at ? "expired" : "replaced";
      const cancelledAt = new Date(at);
      await this.#database
        .update(jobs)
        .set({ cancelledAt, cancelReason })
        .where(and(eq(jobs.id, jobId), isNull(jobs.cancelledAt)));
      row.cancelledAt = cancelledAt;
      row.cancelReason = cancelReason;
    }
    return mapJob(row);
  }

  async cancelJob(
    userId: string,
    jobId: string,
    reason: "expired" | "epoch_closed" | "draining",
    at = Date.now(),
  ): Promise<void> {
    await this.#database
      .update(jobs)
      .set({ cancelledAt: new Date(at), cancelReason: reason })
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId), isNull(jobs.cancelledAt)));
  }

  async markSuperseded(userId: string, jobId: string, at = Date.now()): Promise<void> {
    await this.#database
      .update(jobs)
      .set({ supersededAt: new Date(at) })
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.userId, userId),
          isNull(jobs.supersededAt),
          isNull(jobs.cancelledAt),
        ),
      );
  }

  async findShareByClientId(userId: string, clientShareId: string): Promise<StoredShare | null> {
    const rows = await this.#database
      .select()
      .from(shares)
      .where(and(eq(shares.userId, userId), eq(shares.clientShareId, clientShareId)))
      .limit(1);
    const row = rows[0];
    return row ? loadShare(this.#database, row) : null;
  }

  async findShareBySolution(jobId: string, solutionHash: Uint8Array): Promise<StoredShare | null> {
    const rows = await this.#database
      .select()
      .from(shares)
      .where(and(eq(shares.jobId, jobId), eq(shares.solutionHash, solutionHash)))
      .limit(1);
    const row = rows[0];
    return row ? loadShare(this.#database, row) : null;
  }

  async recordShare(input: RecordShareInput): Promise<StoredShare> {
    const solutionHash = sha256(input.solution);
    const status: ShareStatus = input.verdict.final ? input.verdict.status : "pending";

    return await this.#database.transaction(async (tx) => {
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
    const rows = await this.#database
      .select()
      .from(shares)
      .where(
        and(eq(shares.userId, userId), or(gte(shares.receivedAt, since), eq(shares.final, false))),
      )
      .orderBy(desc(shares.receivedAt))
      .limit(limit);
    if (rows.length === 0) return [];
    rows.reverse();

    const allVerdicts = await loadVerdictsFor(
      this.#database,
      rows.map((row) => row.id),
    );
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
    const rows = await this.#database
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

  async saveTelemetry(input: RigTelemetryInput): Promise<void> {
    const values = {
      rigId: input.rigId,
      lane: input.lane,
      sessionId: input.sessionId ?? null,
      epoch: input.epoch,
      sampledAt: input.sampledAt,
      windowMs: input.windowMs,
      hashesPerSecond: input.hashesPerSecond,
      devices: JSON.stringify(input.devices),
      details: input.details === undefined ? null : JSON.stringify(input.details),
      backend: input.backend ?? null,
      threads: input.threads ?? null,
      jobId: input.jobId ?? null,
      sharesSubmitted: input.shares?.submitted ?? null,
      sharesAccepted: input.shares?.accepted ?? null,
      sharesRejected: input.shares?.rejected ?? null,
      state: input.state ?? null,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ?? null,
      updatedAt: new Date(),
    };
    await this.#database
      .insert(rigTelemetry)
      .values(values)
      .onConflictDoUpdate({
        target: [rigTelemetry.rigId, rigTelemetry.lane],
        set: values,
      });
  }

  async creditSnapshot(userId: string, epoch: number): Promise<CreditSnapshot> {
    // This runs after every share frame and on every session refresh, so the
    // per-share work stays in Postgres. Revisions are append-only; `distinct on`
    // keeps the newest verdict per share and stage before summing, exactly as
    // the previous in-memory fold did. Transferring one aggregate row instead of
    // every verdict keeps the snapshot size independent of epoch activity.
    const rows = await this.#database.execute<CreditAggregateRow>(sql`
      select
        count(*)::int as accepted_shares,
        coalesce(sum(latest.credit), 0)::text as credited_score,
        coalesce(sum(latest.shift), 0)::text as credited_shift
      from (
        select distinct on (v.share_id)
          v.share_id, v.status, v.final, v.credit, v.shift
        from verdicts v
        join shares s on s.id = v.share_id
        join jobs j on j.id = s.job_id
        where s.user_id = ${userId} and j.epoch = ${epoch} and v.stage = 'provider'
        order by v.share_id, v.revision desc
      ) latest
      where latest.final and latest.status = 'accepted'
    `);
    const row = rows[0];
    return {
      epoch,
      acceptedShares: Number(row?.accepted_shares ?? 0),
      creditedScore: BigInt(row?.credited_score ?? "0"),
      pendingScore: 0n,
      creditedShift: Number(row?.credited_shift ?? 0),
    };
  }
}

export const miningStore = new PostgresMiningStore();
