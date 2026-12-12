import { desc, eq } from "drizzle-orm";
import { db, sql } from "../db/client.ts";
import { countRecordEventsSince } from "../jobs/record.ts";
import { identityRecords } from "../jobs/schema.ts";

export type AdminMiningLane = {
  lane: number;
  rigId: string;
  jobId: string;
};

export type AdminMiningIdentity = {
  identity: string;
  epoch: number;
  rigId: string | null;
  userId: string | null;
  jobs: number;
  shares: number;
  qualified: number;
  minScore: string | null;
  maxScore: string | null;
  providerQualified: boolean;
  live: boolean;
  node: string | null;
  /** Latest job per lane for this identity, sorted by lane. */
  lanes: AdminMiningLane[];
};

export type AdminMiningCandidate = {
  shareId: string;
  jobId: string;
  identity: string | null;
  userId: string;
  status: string;
  final: boolean;
  score: string | null;
  providerScore: string | null;
  providerState: string | null;
  shift: number | null;
  receivedAt: string;
};

export type AdminMiningProgress = {
  jobs: number;
  shares: number;
  accepted: number;
  pending: number;
  rejected: number;
  blocked: number;
  qualifiedIdentities: number;
};

export type AdminMiningRecord = {
  identity: string;
  epoch: number;
  shift: number;
  error: string;
  tick: number;
  index: number;
  source: string;
  onchainTick: number | null;
  onchainIndex: number | null;
  onchainCommittedAt: string | null;
  updatedAt: string;
};

export type AdminMiningOverview = {
  epoch: number;
  identities: AdminMiningIdentity[];
  candidates: AdminMiningCandidate[];
  records: AdminMiningRecord[];
  /** New identity records appended in the last hour for this epoch. */
  recordsPerHour: number;
  progress: AdminMiningProgress;
  scores: { min: string | null; average: string | null; max: string | null };
  generatedAt: string;
};

/** Current-epoch aggregates for `/metrics`; no identifiers or payloads. */
export type MiningMetricsSnapshot = AdminMiningProgress & { epoch: number };

type IdentityRow = {
  identity: string;
  epoch: number;
  rig_id: string | null;
  user_id: string | null;
  jobs: number;
  shares: number;
  qualified: number;
  min_score: string | null;
  max_score: string | null;
  provider_qualified: boolean;
  live: boolean;
  node: string | null;
  lanes: { lane: number; rigId: string; jobId: string }[] | null;
};

type CandidateRow = {
  share_id: string;
  job_id: string;
  identity: string | null;
  user_id: string;
  status: string;
  final: boolean;
  score: string | null;
  provider_score: string | null;
  provider_state: string | null;
  shift: number | null;
  received_at: Date;
};

type ProgressRow = {
  jobs: number;
  shares: number;
  accepted: number;
  pending: number;
  rejected: number;
  blocked: number;
};

type CountRow = {
  qualified_identities: number;
};

type ScoreRow = {
  min: string | null;
  average: string | null;
  max: string | null;
};

function asInt(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

async function resolveEpoch(requestedEpoch: number | null): Promise<number> {
  if (requestedEpoch !== null) return requestedEpoch;
  const latest = await sql<{ epoch: number | null }[]>`
    select max(epoch)::int as epoch from jobs
  `;
  return asInt(latest[0]?.epoch) ?? 0;
}

/**
 * Identities with at least one accepted or accepted-uncommitted share. Counted
 * in SQL because the identity list is capped at 200 rows, so deriving it from
 * that list under-reports a busy epoch.
 */
async function countQualifiedIdentities(epoch: number): Promise<number> {
  const rows = await sql<CountRow[]>`
    select count(*)::int as qualified_identities
    from provider_assignments
    where epoch = ${epoch}
      and qualified = true
      and live = true
      and should_mine_for = true
  `;
  return Number(rows[0]?.qualified_identities ?? 0);
}

/** Current-epoch aggregates used by the `/metrics` scrape; no identifiers. */
export async function readMiningMetrics(
  requestedEpoch: number | null = null,
): Promise<MiningMetricsSnapshot> {
  const epoch = await resolveEpoch(requestedEpoch);
  const [progressRows, qualifiedIdentities] = await Promise.all([
    sql<ProgressRow[]>`
      select
        count(distinct j.id) filter (where j.cancelled_at is null)::int as jobs,
        count(s.id)::int as shares,
        count(s.id) filter (where s.status = 'accepted')::int as accepted,
        count(s.id) filter (where s.status in ('pending', 'received', 'submitting'))::int as pending,
        count(s.id) filter (where s.status = 'rejected')::int as rejected,
        count(s.id) filter (where s.status = 'blocked')::int as blocked
      from jobs j
      left join shares s on s.job_id = j.id
      where j.epoch = ${epoch}
    `,
    countQualifiedIdentities(epoch),
  ]);

  const row = progressRows[0];
  return {
    epoch,
    jobs: Number(row?.jobs ?? 0),
    shares: Number(row?.shares ?? 0),
    accepted: Number(row?.accepted ?? 0),
    pending: Number(row?.pending ?? 0),
    rejected: Number(row?.rejected ?? 0),
    blocked: Number(row?.blocked ?? 0),
    qualifiedIdentities,
  };
}

/** Real provider/mining state for the operations workspace. */
export async function readAdminMiningOverview(
  requestedEpoch: number | null,
): Promise<AdminMiningOverview> {
  const epoch = await resolveEpoch(requestedEpoch);

  const [identityRows, candidateRows, recordRows, recordsPerHour, scoreRows, mining] =
    await Promise.all([
      sql<IdentityRow[]>`
      select
        pa.identity,
        pa.epoch,
        min(pji.rig_id) as rig_id,
        min(pji.user_id) as user_id,
        count(distinct pji.job_id)::int as jobs,
        count(distinct s.id)::int as shares,
        count(distinct s.id) filter (
          where s.status = 'accepted'
             or ps.state in ('accepted', 'accepted_uncommitted')
        )::int as qualified,
        min(s.score)::text as min_score,
        max(s.score)::text as max_score,
        pa.qualified as provider_qualified,
        pa.live,
        pa.node,
        lanes.lanes
      from provider_assignments pa
      left join provider_job_identities pji
        on pji.identity = pa.identity and pji.epoch = pa.epoch
      left join jobs j on j.id = pji.job_id and j.epoch = pa.epoch
      left join shares s on s.job_id = pji.job_id
      left join provider_submissions ps on ps.share_id = s.id
      left join lateral (
        select jsonb_agg(
          jsonb_build_object('lane', x.lane, 'rigId', x.rig_id, 'jobId', x.job_id)
          order by x.lane
        ) as lanes
        from (
          select distinct on (p.lane) p.lane, p.rig_id, p.job_id
          from provider_job_identities p
          where p.identity = pa.identity and p.epoch = pa.epoch
          order by p.lane, p.created_at desc
        ) x
      ) lanes on true
      where pa.epoch = ${epoch}
      group by pa.identity, pa.epoch, pa.qualified, pa.live, pa.node, lanes.lanes
      order by provider_qualified desc, shares desc, pa.identity
      limit 200
    `,
      sql<CandidateRow[]>`
      select
        s.id as share_id,
        s.job_id,
        coalesce(pji.identity, ps.identity) as identity,
        s.user_id,
        s.status,
        s.final,
        s.score::text as score,
        ps.provider_score::text as provider_score,
        ps.state as provider_state,
        s.shift,
        s.received_at
      from shares s
      join jobs j on j.id = s.job_id
      left join provider_job_identities pji on pji.job_id = s.job_id
      left join provider_submissions ps on ps.share_id = s.id
      where j.epoch = ${epoch}
      order by s.received_at desc
      limit 200
    `,
      db
        .select()
        .from(identityRecords)
        .where(eq(identityRecords.epoch, epoch))
        .orderBy(desc(identityRecords.updatedAt))
        .limit(200),
      countRecordEventsSince(db, new Date(Date.now() - 3_600_000), epoch),
      sql<ScoreRow[]>`
      select
        min(s.score)::text as min,
        avg(s.score)::text as average,
        max(s.score)::text as max
      from shares s
      join jobs j on j.id = s.job_id
      where j.epoch = ${epoch} and s.score is not null
    `,
      readMiningMetrics(epoch),
    ]);

  const identities = identityRows.map((row) => ({
    identity: row.identity,
    epoch: Number(row.epoch),
    rigId: row.rig_id,
    userId: row.user_id,
    jobs: Number(row.jobs),
    shares: Number(row.shares),
    qualified: Number(row.qualified),
    minScore: row.min_score,
    maxScore: row.max_score,
    providerQualified: Boolean(row.provider_qualified),
    live: Boolean(row.live),
    node: row.node,
    lanes: Array.isArray(row.lanes)
      ? row.lanes.map((lane) => ({
          lane: Number(lane.lane),
          rigId: lane.rigId,
          jobId: lane.jobId,
        }))
      : [],
  }));

  const candidates = candidateRows.map((row) => ({
    shareId: row.share_id,
    jobId: row.job_id,
    identity: row.identity,
    userId: row.user_id,
    status: row.status,
    final: Boolean(row.final),
    score: row.score,
    providerScore: row.provider_score,
    providerState: row.provider_state,
    shift: row.shift === null ? null : Number(row.shift),
    receivedAt: new Date(row.received_at).toISOString(),
  }));

  return {
    epoch,
    identities,
    candidates,
    records: recordRows.map((row) => ({
      identity: row.identity,
      epoch: row.epoch,
      shift: row.shift,
      error: row.error,
      tick: row.tick,
      index: row.index,
      source: row.source,
      onchainTick: row.onchainTick,
      onchainIndex: row.onchainIndex,
      onchainCommittedAt: row.onchainCommittedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    })),
    recordsPerHour,
    progress: {
      jobs: mining.jobs,
      shares: mining.shares,
      accepted: mining.accepted,
      pending: mining.pending,
      rejected: mining.rejected,
      blocked: mining.blocked,
      qualifiedIdentities: mining.qualifiedIdentities,
    },
    scores: {
      min: scoreRows[0]?.min ?? null,
      average: scoreRows[0]?.average ?? null,
      max: scoreRows[0]?.max ?? null,
    },
    generatedAt: new Date().toISOString(),
  };
}
