import { type SQL, sql } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import { metrics } from "../observability/metrics.ts";

/**
 * Retention windows. Every value is in days unless the name says otherwise.
 * Accepted and payout-referenced shares pin their job: the sweeper never
 * deletes evidence that a credit or a payout can still cite.
 */
export const ANN_RETENTION_DAYS = 7;
export const JOB_RETENTION_DAYS = 180;
export const TASK_ARTIFACT_RETENTION_DAYS = 7;
export const UNRESOLVED_RETENTION_DAYS = 7;
/** Dead-lettered share queue rows are evidence only for a short while. */
export const SHARE_QUEUE_RETENTION_DAYS = 7;
export const PROVIDER_IDENTITY_RETENTION_DAYS = 30;

/** Maximum rows touched by one statement/run; keeps locks and WAL bounded. */
export const RETENTION_BATCH_SIZE = 1_000;

const PROVIDER_UNRESOLVED_STATES = [
  "pending",
  "submitting",
  "awaiting_verdict",
  "accepted_uncommitted",
] as const;

const DAY_MS = 86_400_000;

export interface RetentionOptions {
  /** Report candidate counts and bytes without mutating anything. */
  dryRun?: boolean;
  /** Maximum rows per category for this run. */
  batchSize?: number;
  /** Clock override for tests. */
  now?: Date;
}

export interface RetentionCandidates {
  jobs: number;
  shares: number;
  verdicts: number;
  providerSubmissions: number;
  taskArtifacts: number;
  providerJobIdentities: number;
  providerParentStates: number;
  parentAnns: number;
  shareQueue: number;
}

export interface RetentionResult {
  dryRun: boolean;
  aborted: boolean;
  candidates: RetentionCandidates;
  deleted: Omit<RetentionCandidates, "parentAnns">;
  parentAnnsNulled: number;
  bytes: { parentAnns: number; taskArtifacts: number };
}

function log(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

function logError(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "error", event, ...fields }));
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23503"
  );
}

function emptyCandidates(): RetentionCandidates {
  return {
    jobs: 0,
    shares: 0,
    verdicts: 0,
    providerSubmissions: 0,
    taskArtifacts: 0,
    providerJobIdentities: 0,
    providerParentStates: 0,
    parentAnns: 0,
    shareQueue: 0,
  };
}

function emptyDeleted(): RetentionResult["deleted"] {
  return {
    jobs: 0,
    shares: 0,
    verdicts: 0,
    providerSubmissions: 0,
    taskArtifacts: 0,
    providerJobIdentities: 0,
    providerParentStates: 0,
    shareQueue: 0,
  };
}

interface CountRow extends Record<string, unknown> {
  count: number | string;
  bytes?: string | null;
}

function numberValue(value: number | string | undefined | null): number {
  return Number(value ?? 0);
}

interface CandidateJobRow extends Record<string, unknown> {
  id: string;
}

type RetentionTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type RetentionQueryExecutor = Pick<Db | RetentionTransaction, "execute">;

/** `in (...)` list for text/uuid ids; raw array parameters do not survive
 * postgres.js's statement encoding with the project's `prepare: false`. */
function sqlIdList(ids: readonly string[]): SQL {
  if (ids.length === 0) return sql`null`;
  return sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
}

/** `FOR UPDATE SKIP LOCKED` candidates; the mutation path locks these rows. */
async function candidateJobIds(
  tx: RetentionTransaction,
  cutoff: Date,
  limit: number,
  lock: boolean,
): Promise<string[]> {
  const rows = await tx.execute<CandidateJobRow>(sql`
    select j.id
    from jobs j
    where j.deadline_at < ${cutoff.toISOString()}::timestamptz
      and not exists (
        select 1
        from shares s
        where s.job_id = j.id
          and (
            s.status = 'accepted'
            or exists (select 1 from share_credits c where c.share_id = s.id)
          )
      )
    order by j.deadline_at
    limit ${limit}
    ${lock ? sql`for update skip locked` : sql``}
  `);
  return rows.map((row) => row.id);
}

async function candidateShareIds(
  tx: RetentionTransaction,
  jobIds: readonly string[],
  unresolvedCutoff: Date,
  limit: number,
): Promise<string[]> {
  const jobFilter = jobIds.length > 0 ? sql`s.job_id in (${sqlIdList(jobIds)})` : sql`false`;
  const rows = await tx.execute<{ id: string }>(sql`
    select s.id
    from shares s
    where s.status <> 'accepted'
      and not exists (select 1 from share_credits c where c.share_id = s.id)
      and not exists (
        select 1
        from provider_submissions p
        where p.share_id = s.id
          and p.state in (${sql.join(
            PROVIDER_UNRESOLVED_STATES.map((state) => sql`${state}`),
            sql`, `,
          )})
      )
      and (
        (s.final = false and s.received_at < ${unresolvedCutoff.toISOString()}::timestamptz)
        or (${jobFilter})
      )
    order by s.received_at
    limit ${limit}
  `);
  return rows.map((row) => row.id);
}

async function countRows(
  tx: RetentionQueryExecutor,
  query: SQL,
): Promise<{ count: number; bytes: number }> {
  const rows = await tx.execute<CountRow>(query);
  return {
    count: numberValue(rows[0]?.count),
    bytes: numberValue(rows[0]?.bytes),
  };
}

/**
 * Null old parent ANNs while keeping the job row, its FK references and its
 * audit trail. A null ANN job is never served or reused; the provider-source
 * reuse query requires a non-null ANN and a future deadline.
 */
async function nullOldParentAnns(
  database: Db,
  cutoff: Date,
  limit: number,
  dryRun: boolean,
): Promise<{ count: number; bytes: number }> {
  const stats = await countRows(
    database,
    sql`
      select count(*)::int as count,
        coalesce(sum(octet_length(parent_ann)), 0)::bigint::text as bytes
      from (
        select parent_ann
        from jobs
        where parent_ann is not null and deadline_at < ${cutoff.toISOString()}::timestamptz
        order by deadline_at
        limit ${limit}
      ) old
    `,
  );
  if (dryRun || stats.count === 0) return stats;

  const updated = await database.execute<{ id: string }>(sql`
    update jobs
    set parent_ann = null
    where id in (
      select id
      from jobs
      where parent_ann is not null and deadline_at < ${cutoff.toISOString()}::timestamptz
      order by deadline_at
      limit ${limit}
    )
    returning id
  `);
  return { count: updated.length, bytes: stats.bytes };
}

/**
 * Run one bounded retention pass.
 *
 * The deletion transaction removes children before their parents and locks
 * candidate jobs with `FOR UPDATE SKIP LOCKED`, so concurrent replicas can run
 * the same pass without deleting the same row twice or deadlocking. A foreign
 * key violation rolls the whole transaction back and increments a counter for
 * an operator; it never leaves a half-deleted job.
 */
export async function runRetention(
  options: RetentionOptions = {},
  database: Db = db,
): Promise<RetentionResult> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun ?? false;
  const limit = Math.max(1, Math.floor(options.batchSize ?? RETENTION_BATCH_SIZE));
  const day = (days: number) => new Date(now.getTime() - days * DAY_MS);

  const annCutoff = day(ANN_RETENTION_DAYS);
  const jobCutoff = day(JOB_RETENTION_DAYS);
  const unresolvedCutoff = day(UNRESOLVED_RETENTION_DAYS);
  const artifactCutoff = day(TASK_ARTIFACT_RETENTION_DAYS);
  const shareQueueCutoff = day(SHARE_QUEUE_RETENTION_DAYS);
  const identityCutoff = day(PROVIDER_IDENTITY_RETENTION_DAYS);

  const candidates = emptyCandidates();
  const deleted = emptyDeleted();
  let parentAnnsNulled = 0;
  let parentAnnBytes = 0;

  // `parent_ann` is outside the transaction: nulling it is independently safe
  // and does not participate in any FK chain.
  const ann = await nullOldParentAnns(database, annCutoff, limit, dryRun);
  parentAnnsNulled = ann.count;
  parentAnnBytes = ann.bytes;
  candidates.parentAnns = ann.count;
  if (!dryRun && ann.count > 0) {
    metrics.incrementCounter(
      "glyph_pool_retention_ann_nulled_total",
      "Completed job rows whose parent ANN was nulled by retention.",
      {},
      ann.count,
    );
  }

  const artifactStats = await countRows(
    database,
    sql`
      select count(*)::int as count, coalesce(sum(t.size_bytes), 0)::bigint::text as bytes
      from task_artifacts t
      where t.created_at < ${artifactCutoff.toISOString()}::timestamptz
        and not exists (
          select 1 from jobs j where j.artifact_sha256 = decode(t.sha256, 'hex')
        )
      limit 1
    `,
  );
  candidates.taskArtifacts = artifactStats.count;

  const shareQueueStats = await countRows(
    database,
    sql`
      select count(*)::int as count
      from share_queue
      where dead_at is not null
        and dead_at < ${shareQueueCutoff.toISOString()}::timestamptz
      limit 1
    `,
  );
  candidates.shareQueue = shareQueueStats.count;

  try {
    const result = await database.transaction(async (tx) => {
      const jobIds = await candidateJobIds(tx, jobCutoff, limit, !dryRun);
      const shareIds = await candidateShareIds(tx, jobIds, unresolvedCutoff, limit);

      if (dryRun) {
        const verdictCount = await countRows(
          tx,
          sql`select count(*)::int as count from verdicts v
              where v.share_id in (${sqlIdList(shareIds)})`,
        );
        const submissionCount = await countRows(
          tx,
          sql`select count(*)::int as count from provider_submissions p
              where p.share_id in (${sqlIdList(shareIds)})`,
        );
        const identityCount = await countRows(
          tx,
          sql`select count(*)::int as count from provider_job_identities p
              where p.job_id in (${sqlIdList(jobIds)})
                 or (p.created_at < ${identityCutoff.toISOString()}::timestamptz
                     and exists (select 1 from jobs j
                                 where j.id = p.job_id and j.cancelled_at is not null))`,
        );
        const parentStateCount = await countRows(
          tx,
          sql`select count(*)::int as count from provider_parent_states s
              where s.updated_at < ${identityCutoff.toISOString()}::timestamptz`,
        );
        return {
          jobs: jobIds.length,
          shares: shareIds.length,
          verdicts: verdictCount.count,
          providerSubmissions: submissionCount.count,
          providerJobIdentities: identityCount.count,
          providerParentStates: parentStateCount.count,
        };
      }

      if (shareIds.length > 0) {
        const removedVerdicts = await tx.execute<{ id: string }>(sql`
          delete from verdicts
          where share_id in (${sqlIdList(shareIds)})
          returning id
        `);
        deleted.verdicts = removedVerdicts.length;

        const removedSubmissions = await tx.execute<{ share_id: string }>(sql`
          delete from provider_submissions
          where share_id in (${sqlIdList(shareIds)})
            and state not in (${sql.join(
              PROVIDER_UNRESOLVED_STATES.map((state) => sql`${state}`),
              sql`, `,
            )})
          returning share_id
        `);
        deleted.providerSubmissions = removedSubmissions.length;

        const removedShares = await tx.execute<{ id: string }>(sql`
          delete from shares
          where id in (${sqlIdList(shareIds)}) and status <> 'accepted'
          returning id
        `);
        deleted.shares = removedShares.length;
      }

      // Identity mappings must go before the job row (FK RESTRICT). Old
      // mappings for already-cancelled jobs are swept independently.
      let removedIdentities: { id: string }[] = [];
      if (jobIds.length > 0) {
        removedIdentities = await tx.execute<{ id: string }>(sql`
          delete from provider_job_identities
          where job_id in (${sqlIdList(jobIds)})
          returning job_id as id
        `);
      }
      const agedIdentities = await tx.execute<{ id: string }>(sql`
        delete from provider_job_identities p
        using jobs j
        where p.job_id = j.id
          and j.cancelled_at is not null
          and p.created_at < ${identityCutoff.toISOString()}::timestamptz
        returning p.job_id as id
      `);
      deleted.providerJobIdentities = removedIdentities.length + agedIdentities.length;

      const removedParentStates = await tx.execute<{ id: string }>(sql`
        delete from provider_parent_states
        where ctid in (
          select ctid from provider_parent_states
          where updated_at < ${identityCutoff.toISOString()}::timestamptz
          order by updated_at
          limit ${limit}
        )
        returning identity as id
      `);
      deleted.providerParentStates = removedParentStates.length;

      const removedArtifacts = await tx.execute<{ sha256: string }>(sql`
        delete from task_artifacts t
        where t.ctid in (
          select ctid
          from task_artifacts
          where created_at < ${artifactCutoff.toISOString()}::timestamptz
            and not exists (
              select 1 from jobs j where j.artifact_sha256 = decode(sha256, 'hex')
            )
          order by created_at
          limit ${limit}
        )
        returning sha256
      `);
      deleted.taskArtifacts = removedArtifacts.length;

      // Dead-lettered queue rows are diagnostic only; live rows are untouched.
      const removedQueue = await tx.execute<{ id: string }>(sql`
        delete from share_queue q
        where q.ctid in (
          select ctid
          from share_queue
          where dead_at is not null
            and dead_at < ${shareQueueCutoff.toISOString()}::timestamptz
          order by dead_at
          limit ${limit}
        )
        returning q.id
      `);
      deleted.shareQueue = removedQueue.length;

      // Only now can the job row go. Re-check children and credit evidence:
      // a concurrent share insert may have waited on the row lock.
      const removedJobs = await tx.execute<{ id: string }>(sql`
        delete from jobs j
        where j.id in (${sqlIdList(jobIds)})
          and j.deadline_at < ${jobCutoff.toISOString()}::timestamptz
          and not exists (select 1 from shares s where s.job_id = j.id)
          and not exists (
            select 1
            from share_credits c
            join shares s on s.id = c.share_id
            where s.job_id = j.id
          )
        returning j.id
      `);
      deleted.jobs = removedJobs.length;

      return {
        jobs: candidates.jobs || jobIds.length,
        shares: shareIds.length,
        verdicts: deleted.verdicts,
        providerSubmissions: deleted.providerSubmissions,
        providerJobIdentities: deleted.providerJobIdentities,
        providerParentStates: deleted.providerParentStates,
      };
    });

    if (!dryRun) {
      for (const kind of [
        "jobs",
        "shares",
        "verdicts",
        "provider_submissions",
        "provider_job_identities",
        "provider_parent_states",
        "task_artifacts",
        "share_queue",
      ] as const) {
        const key =
          kind === "provider_submissions"
            ? "providerSubmissions"
            : kind === "provider_job_identities"
              ? "providerJobIdentities"
              : kind === "provider_parent_states"
                ? "providerParentStates"
                : kind === "task_artifacts"
                  ? "taskArtifacts"
                  : kind === "share_queue"
                    ? "shareQueue"
                    : kind;
        const value = deleted[key as keyof typeof deleted];
        if (value > 0) {
          metrics.incrementCounter(
            "glyph_pool_retention_deleted_total",
            "Rows deleted by the hourly retention sweep, by table.",
            { table: kind },
            value,
          );
        }
      }
    }

    return {
      dryRun,
      aborted: false,
      candidates: { ...candidates, ...result },
      deleted,
      parentAnnsNulled,
      bytes: { parentAnns: parentAnnBytes, taskArtifacts: artifactStats.bytes },
    };
  } catch (error) {
    if (!isForeignKeyViolation(error)) throw error;
    metrics.incrementCounter(
      "glyph_pool_retention_fk_abort_total",
      "Retention batches rolled back because a foreign key still referenced a candidate row.",
    );
    logError("retention_fk_abort", {
      error: error instanceof Error ? error.message : String(error),
      dryRun,
    });
    return {
      dryRun,
      aborted: true,
      candidates,
      deleted: emptyDeleted(),
      parentAnnsNulled,
      bytes: { parentAnns: parentAnnBytes, taskArtifacts: artifactStats.bytes },
    };
  }
}

export interface RetentionWorkerOptions {
  intervalMs?: number;
  /** Run immediately at startup; default true. */
  runOnStart?: boolean;
  batchSize?: number;
  database?: Db;
}

export interface RetentionWorker {
  /** Run a pass now; concurrent calls share the in-flight pass. */
  runNow(): Promise<RetentionResult>;
  stop(): void;
}

const DEFAULT_RETENTION_INTERVAL_MS = 60 * 60 * 1_000;

/**
 * Start the hourly retention worker. The pass is bounded and idempotent, so a
 * restart or a second replica only repeats safe work. ANN nulling shares the
 * hourly cadence because it is also bounded by age and batch size.
 */
export function startRetentionWorker(options: RetentionWorkerOptions = {}): RetentionWorker {
  const intervalMs = Math.max(1_000, options.intervalMs ?? DEFAULT_RETENTION_INTERVAL_MS);
  const database = options.database ?? db;
  let stopped = false;
  let inflight: Promise<RetentionResult> | null = null;

  const runNow = (): Promise<RetentionResult> => {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const result = await runRetention(
          options.batchSize === undefined ? {} : { batchSize: options.batchSize },
          database,
        );
        log("retention_pass", {
          dryRun: result.dryRun,
          aborted: result.aborted,
          jobs: result.deleted.jobs,
          shares: result.deleted.shares,
          verdicts: result.deleted.verdicts,
          taskArtifacts: result.deleted.taskArtifacts,
          shareQueue: result.deleted.shareQueue,
          parentAnnsNulled: result.parentAnnsNulled,
        });
        return result;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };

  const timer = setInterval(() => {
    if (stopped) return;
    void runNow().catch((error: unknown) => {
      logError("retention_pass_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, intervalMs);
  if (options.runOnStart !== false) {
    void runNow().catch((error: unknown) => {
      logError("retention_pass_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  return {
    runNow,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
