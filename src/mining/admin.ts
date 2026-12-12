import { db, sql } from "../db/client.ts";
import { countRecordEventsSince } from "../jobs/record.ts";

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
  eligible: boolean | null;
  /** Best record tuple: highest shift wins, then lowest error; tick is provenance. */
  bestShift: number | null;
  bestError: string | null;
  bestTick: number | null;
  recordGap: number | null;
  policyArm: string | null;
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
  recordCandidate: boolean;
  onchainTick: number | null;
  onchainIndex: number | null;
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

/** Record-focused funnel the operations workspace renders. */
export type AdminMiningRecordFunnel = {
  poolAccepted: number;
  providerAccepted: number;
  onchain: number;
  recordCandidates: number;
  records: number;
  acceptedLastHour: number;
  recordsLastHour: number;
};

export type AdminMiningOverview = {
  epoch: number;
  identities: AdminMiningIdentity[];
  candidates: AdminMiningCandidate[];
  records: AdminMiningRecordFunnel;
  /** New identity records appended in the last hour for this epoch (compatibility alias). */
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
  should_mine_for: boolean;
  node: string | null;
  record_shift: number | null;
  record_error: string | null;
  record_tick: number | null;
  best_shift: number | null;
  best_error: string | null;
  best_tick: number | null;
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
  record_candidate: boolean;
  onchain_tick: number | null;
  onchain_index: number | null;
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

type RecordFunnelRow = {
  pool_accepted: number;
  provider_accepted: number;
  onchain: number;
  record_candidates: number;
  records: number;
  accepted_last_hour: number;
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
 * Record funnel for one epoch. A record candidate is an accepted provider
 * submission whose `(shift, provider_score)` strictly beats the stored identity
 * record; rows without a record, shift or score cannot qualify.
 */
async function readRecordFunnel(epoch: number): Promise<RecordFunnelRow> {
  const rows = await sql<RecordFunnelRow[]>`
    with records_now as (
      select identity, shift, error
      from identity_records
      where epoch = ${epoch}
    ),
    accepted as (
      select ps.identity, pv.shift as provider_shift, ps.provider_score
      from provider_submissions ps
      join shares s on s.id = ps.share_id
      left join lateral (
        select v.shift
        from verdicts v
        where v.share_id = ps.share_id and v.stage = 'provider'
        order by v.revision desc
        limit 1
      ) pv on true
      where ps.epoch = ${epoch} and ps.state = 'accepted'
    )
    select
      (
        select count(*)::int
        from shares s
        join jobs j on j.id = s.job_id
        where j.epoch = ${epoch} and s.status = 'accepted'
      ) as pool_accepted,
      (
        select count(*)::int
        from provider_submissions
        where epoch = ${epoch} and state = 'accepted'
      ) as provider_accepted,
      (
        select count(*)::int
        from provider_submissions
        where epoch = ${epoch} and onchain_tick is not null
      ) as onchain,
      (select count(*)::int from records_now) as records,
      (
        select count(*)::int
        from provider_submissions
        where epoch = ${epoch}
          and state = 'accepted'
          and updated_at >= now() - interval '1 hour'
      ) as accepted_last_hour,
      (
        select count(*)::int
        from accepted a
        join records_now r on r.identity = a.identity
        where a.provider_shift is not null
          and a.provider_score is not null
          and (
            a.provider_shift > r.shift
            or (a.provider_shift = r.shift and a.provider_score < r.error)
          )
      ) as record_candidates
  `;
  const row = rows[0];
  return {
    pool_accepted: Number(row?.pool_accepted ?? 0),
    provider_accepted: Number(row?.provider_accepted ?? 0),
    onchain: Number(row?.onchain ?? 0),
    record_candidates: Number(row?.record_candidates ?? 0),
    records: Number(row?.records ?? 0),
    accepted_last_hour: Number(row?.accepted_last_hour ?? 0),
  };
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

  const [identityRows, candidateRows, funnel, recordsLastHour, scoreRows, mining] =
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
        pa.should_mine_for,
        pa.node,
        rec.shift as record_shift,
        rec.error::text as record_error,
        rec.tick as record_tick,
        best.shift as best_shift,
        best.score::text as best_error,
        best.tick as best_tick,
        lanes.lanes
      from provider_assignments pa
      left join provider_job_identities pji
        on pji.identity = pa.identity and pji.epoch = pa.epoch
      left join jobs j on j.id = pji.job_id and j.epoch = pa.epoch
      left join shares s on s.job_id = pji.job_id
      left join provider_submissions ps on ps.share_id = s.id
      left join lateral (
        select ir.shift, ir.error, ir.tick
        from identity_records ir
        where ir.identity = pa.identity and ir.epoch = pa.epoch
        limit 1
      ) rec on true
      left join lateral (
        select p.shift, p.score, p.tick
        from provider_parent_states p
        where p.identity = pa.identity
          and p.epoch = pa.epoch
          and p.shift is not null
          and p.score is not null
        order by p.shift desc, p.score asc, p.tick asc, p.index asc
        limit 1
      ) best on true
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
      group by
        pa.identity,
        pa.epoch,
        pa.qualified,
        pa.live,
        pa.should_mine_for,
        pa.node,
        rec.shift,
        rec.error,
        rec.tick,
        best.shift,
        best.score,
        best.tick,
        lanes.lanes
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
        s.received_at,
        ps.onchain_tick,
        ps.onchain_index,
        (
          ps.state = 'accepted'
          and pv.shift is not null
          and ps.provider_score is not null
          and ir.shift is not null
          and (
            pv.shift > ir.shift
            or (pv.shift = ir.shift and ps.provider_score < ir.error)
          )
        ) as record_candidate
      from shares s
      join jobs j on j.id = s.job_id
      left join provider_job_identities pji on pji.job_id = s.job_id
      left join provider_submissions ps on ps.share_id = s.id
      left join lateral (
        select v.shift
        from verdicts v
        where v.share_id = s.id and v.stage = 'provider'
        order by v.revision desc
        limit 1
      ) pv on true
      left join identity_records ir
        on ir.identity = coalesce(pji.identity, ps.identity)
        and ir.epoch = j.epoch
      where j.epoch = ${epoch}
      order by s.received_at desc
      limit 200
    `,
      readRecordFunnel(epoch),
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

  const records: AdminMiningRecordFunnel = {
    poolAccepted: funnel.pool_accepted,
    providerAccepted: funnel.provider_accepted,
    onchain: funnel.onchain,
    recordCandidates: funnel.record_candidates,
    records: funnel.records,
    acceptedLastHour: funnel.accepted_last_hour,
    recordsLastHour,
  };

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
    eligible: Boolean(row.provider_qualified && row.live && row.should_mine_for),
    bestShift: row.record_shift ?? row.best_shift,
    bestError: row.record_error ?? row.best_error,
    bestTick: asInt(row.record_tick ?? row.best_tick),
    recordGap: null,
    policyArm: null,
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
    recordCandidate: Boolean(row.record_candidate),
    onchainTick: row.onchain_tick === null ? null : Number(row.onchain_tick),
    onchainIndex: row.onchain_index === null ? null : Number(row.onchain_index),
  }));

  return {
    epoch,
    identities,
    candidates,
    records,
    recordsPerHour: recordsLastHour,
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
