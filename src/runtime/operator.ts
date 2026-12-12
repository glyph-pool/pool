/**
 * Operator snapshot. One admin-only read of every runtime surface we own:
 * process, database/redis, provider, scorer, gateway, rigs, telemetry, jobs,
 * shares, assignments and the engine tables when they exist.
 */
import { sql } from "../db/client.ts";
import { checkReadiness, type ReadinessReport } from "../readiness.ts";
import {
  getMiningRuntimeStatus,
  type MiningObservabilitySnapshot,
  type MiningRuntimeStatus,
  readMiningObservability,
} from "./status.ts";

export interface OperatorProcess {
  pid: number;
  bun: string;
  uptimeSeconds: number;
  memory: { rss: number; heapUsed: number; heapTotal: number; external: number };
}

export interface OperatorLaneRow {
  lane: number;
  identity: string | null;
  jobId: string | null;
  state: string | null;
  hashesPerSecond: string | null;
  updatedAt: string | null;
}

export interface OperatorTelemetryRow {
  rigId: string;
  rigName: string;
  state: string | null;
  backend: string | null;
  threads: number | null;
  hashesPerSecond: string | null;
  epoch: number | null;
  jobId: string | null;
  accepted: number | null;
  rejected: number | null;
  updatedAt: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  /** Live lanes for this rig, sorted by lane. */
  lanes: OperatorLaneRow[];
}

/** One verdict as the operator needs to read it: no solution bytes or credentials. */
export interface RigShareVerdictDiagnostic {
  shareId: string;
  jobId: string;
  /** `pool` verdicts are written at admission, `provider` ones after submission. */
  stage: string;
  status: string;
  final: boolean;
  /** Machine-readable rejection/stale code, e.g. `PROVIDER_STALE`; null when accepted. */
  reasonCode: string | null;
  providerStatus: string | null;
  score: string | null;
  shift: number | null;
  createdAt: string;
}

/** Latest durable submission journal row for a rig. */
export interface RigProviderSubmissionDiagnostic {
  state: string;
  attempts: number;
  providerStatus: string | null;
  providerVerdict: string | null;
  submittedAt: string | null;
  finalizedAt: string | null;
  nextAttemptAt: string | null;
  updatedAt: string | null;
  /**
   * Truncated operator message. Tokens are already redacted by the provider
   * client; URLs are replaced so a provider endpoint never reaches the API.
   */
  lastError: string | null;
}

export interface RigShareDiagnostic {
  rigId: string;
  rigName: string;
  /** Latest job this rig received, regardless of epoch. */
  lastJob: {
    jobId: string;
    epoch: number;
    issuedAt: string;
    deadline: string;
    cancelledAt: string | null;
    cancelReason: string | null;
  } | null;
  /** Share counts for the diagnostic epoch (the newest job epoch by default). */
  shares: {
    total: number;
    byStatus: Record<string, number>;
  };
  /** Latest revision per share/stage for the diagnostic epoch, newest first. */
  latestVerdicts: RigShareVerdictDiagnostic[];
  /** Reason codes for those latest verdicts, largest count first. */
  verdictReasons: { stage: string; status: string; reasonCode: string; count: number }[];
  /** Durable provider submission journal for the diagnostic epoch. */
  providerSubmissions: {
    total: number;
    byState: Record<string, number>;
    latest: RigProviderSubmissionDiagnostic | null;
  };
}

export interface OperatorStatus {
  generatedAt: string;
  process: OperatorProcess;
  readiness: ReadinessReport;
  runtime: MiningRuntimeStatus;
  observability: MiningObservabilitySnapshot;
  rigs: { total: number; active: number; revoked: number; seenLast5m: number };
  telemetry: OperatorTelemetryRow[];
  jobs: { currentEpoch: number | null; open: number; cancelled: number };
  shares: {
    total: number;
    pending: number;
    accepted: number;
    rejected: number;
    stale: number;
    blocked: number;
  };
  provider: {
    assignments: number;
    liveAssignments: number;
    qualified: number;
    leases: number;
    activeLeases: number;
  };
  engine: {
    nodes: number | null;
    lines: number | null;
    plans: number | null;
    episodes: number | null;
  };
  /** Per-rig diagnosis of why shares were or were not accepted. */
  shareDiagnostics: OperatorShareDiagnostics;
}

export interface OperatorShareDiagnostics {
  /** Epoch the per-rig share counts describe; null when no jobs exist. */
  epoch: number | null;
  rigs: RigShareDiagnostic[];
}

type CountRow = { value: number | string | null };

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function asInt(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
}

async function tableCount(table: string): Promise<number | null> {
  const rows = await sql<{ exists: string | null }[]>`
    select to_regclass(${`public.${table}`})::text as exists
  `;
  if (!rows[0]?.exists) return null;
  const countRows = await sql.unsafe<CountRow[]>(`select count(*)::int as value from ${table}`);
  return asInt(countRows[0]?.value);
}

interface RigNameRow {
  rig_id: string;
  name: string;
}

interface LaneRow {
  rig_id: string;
  lane: number;
  state: string | null;
  hashes_per_second: string | null;
  job_id: string | null;
  updated_at: Date;
  lease_identity: string | null;
  job_identity: string | null;
  mapped_job_id: string | null;
}

interface ShareStatusCountRow {
  rig_id: string;
  status: string;
  count: number;
}

interface VerdictReasonRow {
  rig_id: string;
  stage: string;
  status: string;
  reason_code: string;
  count: number;
}

interface LatestVerdictRow {
  rig_id: string;
  share_id: string;
  job_id: string;
  stage: string;
  status: string;
  final: boolean;
  reason_code: string | null;
  provider_status: string | null;
  score: string | null;
  shift: number | null;
  created_at: Date;
}

interface LastJobRow {
  rig_id: string;
  job_id: string;
  epoch: number;
  issued_at: Date;
  deadline_at: Date;
  cancelled_at: Date | null;
  cancel_reason: string | null;
}

interface SubmissionStateRow {
  rig_id: string;
  state: string;
  count: number;
}

interface LatestSubmissionRow {
  rig_id: string;
  state: string;
  attempts: number;
  provider_status: string | null;
  provider_verdict: string | null;
  submitted_at: Date | null;
  finalized_at: Date | null;
  next_attempt_at: Date | null;
  updated_at: Date;
  last_error: string | null;
}

const MAX_DIAGNOSTIC_DETAIL = 200;

/** Strip endpoint URLs (which may carry a path token) and bound the message length. */
function diagnosticDetail(value: string | null): string | null {
  if (value === null) return null;
  const withoutUrls = value.replace(/https?:\/\/\S+/gi, "[url]");
  return withoutUrls.length <= MAX_DIAGNOSTIC_DETAIL
    ? withoutUrls
    : `${withoutUrls.slice(0, MAX_DIAGNOSTIC_DETAIL - 1)}…`;
}

interface RigAccumulator {
  name: string;
  shareCounts: Map<string, number>;
  reasons: Map<string, { stage: string; status: string; reasonCode: string; count: number }>;
  verdicts: RigShareVerdictDiagnostic[];
  lastJob: RigShareDiagnostic["lastJob"];
  submissionCounts: Map<string, number>;
  latestSubmission: RigProviderSubmissionDiagnostic | null;
}

function bump(map: Map<string, number>, key: string, count: number): void {
  map.set(key, (map.get(key) ?? 0) + count);
}

function countObject(counts: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function buildShareDiagnostics(input: {
  epoch: number | null;
  rigNames: RigNameRow[];
  shareStatuses: ShareStatusCountRow[];
  reasons: VerdictReasonRow[];
  latestVerdicts: LatestVerdictRow[];
  lastJobs: LastJobRow[];
  submissionStates: SubmissionStateRow[];
  latestSubmissions: LatestSubmissionRow[];
}): OperatorShareDiagnostics {
  const rigs = new Map<string, RigAccumulator>();
  const accumulator = (rigId: string): RigAccumulator => {
    const existing = rigs.get(rigId);
    if (existing) return existing;
    const created: RigAccumulator = {
      name: rigId,
      shareCounts: new Map(),
      reasons: new Map(),
      verdicts: [],
      lastJob: null,
      submissionCounts: new Map(),
      latestSubmission: null,
    };
    rigs.set(rigId, created);
    return created;
  };

  for (const row of input.rigNames) {
    accumulator(row.rig_id).name = row.name;
  }
  for (const row of input.shareStatuses) {
    bump(accumulator(row.rig_id).shareCounts, row.status, asInt(row.count));
  }
  for (const row of input.reasons) {
    const entry = accumulator(row.rig_id);
    const key = `${row.stage}\u0000${row.status}\u0000${row.reason_code}`;
    const existing = entry.reasons.get(key);
    if (existing) {
      existing.count += asInt(row.count);
    } else {
      entry.reasons.set(key, {
        stage: row.stage,
        status: row.status,
        reasonCode: row.reason_code,
        count: asInt(row.count),
      });
    }
  }
  for (const row of input.latestVerdicts) {
    accumulator(row.rig_id).verdicts.push({
      shareId: row.share_id,
      jobId: row.job_id,
      stage: row.stage,
      status: row.status,
      final: Boolean(row.final),
      reasonCode: row.reason_code,
      providerStatus: row.provider_status,
      score: row.score,
      shift: row.shift === null ? null : Number(row.shift),
      createdAt: iso(row.created_at) ?? "",
    });
  }
  for (const row of input.lastJobs) {
    accumulator(row.rig_id).lastJob = {
      jobId: row.job_id,
      epoch: asInt(row.epoch),
      issuedAt: iso(row.issued_at) ?? "",
      deadline: iso(row.deadline_at) ?? "",
      cancelledAt: iso(row.cancelled_at),
      cancelReason: row.cancel_reason,
    };
  }
  for (const row of input.submissionStates) {
    bump(accumulator(row.rig_id).submissionCounts, row.state, asInt(row.count));
  }
  for (const row of input.latestSubmissions) {
    accumulator(row.rig_id).latestSubmission = {
      state: row.state,
      attempts: asInt(row.attempts),
      providerStatus: row.provider_status,
      providerVerdict: row.provider_verdict,
      submittedAt: iso(row.submitted_at),
      finalizedAt: iso(row.finalized_at),
      nextAttemptAt: iso(row.next_attempt_at),
      updatedAt: iso(row.updated_at),
      lastError: diagnosticDetail(row.last_error),
    };
  }

  const diagnostics: RigShareDiagnostic[] = [...rigs.entries()].map(([rigId, entry]) => {
    const shareCounts = [...entry.shareCounts.values()].reduce((sum, count) => sum + count, 0);
    const submissionTotal = [...entry.submissionCounts.values()].reduce(
      (sum, count) => sum + count,
      0,
    );
    return {
      rigId,
      rigName: entry.name,
      lastJob: entry.lastJob,
      shares: { total: shareCounts, byStatus: countObject(entry.shareCounts) },
      latestVerdicts: entry.verdicts,
      verdictReasons: [...entry.reasons.values()].sort(
        (a, b) =>
          b.count - a.count ||
          a.reasonCode.localeCompare(b.reasonCode) ||
          a.stage.localeCompare(b.stage),
      ),
      providerSubmissions: {
        total: submissionTotal,
        byState: countObject(entry.submissionCounts),
        latest: entry.latestSubmission,
      },
    };
  });
  diagnostics.sort((a, b) => a.rigName.localeCompare(b.rigName) || a.rigId.localeCompare(b.rigId));

  return { epoch: input.epoch, rigs: diagnostics };
}

export async function readOperatorStatus(
  requestedEpoch: number | null = null,
): Promise<OperatorStatus> {
  const [
    readiness,
    rigRows,
    telemetryRows,
    laneRows,
    jobRows,
    shareRows,
    assignmentRows,
    leaseRows,
  ] = await Promise.all([
    checkReadiness(),
    sql<
      {
        total: number;
        active: number;
        revoked: number;
        seen_last_5m: number;
      }[]
    >`
        select
          count(*)::int as total,
          count(*) filter (where revoked_at is null)::int as active,
          count(*) filter (where revoked_at is not null)::int as revoked,
          count(*) filter (where last_seen_at > now() - interval '5 minutes')::int as seen_last_5m
        from rigs
      `,
    sql<
      {
        rig_id: string;
        name: string;
        state: string | null;
        backend: string | null;
        threads: number | null;
        hashes_per_second: string | null;
        epoch: number | null;
        job_id: string | null;
        shares_accepted: number | null;
        shares_rejected: number | null;
        updated_at: Date | null;
        last_seen_at: Date | null;
        revoked_at: Date | null;
      }[]
    >`
        select
          r.id as rig_id, r.name, t.state, t.backend, t.threads, t.hashes_per_second,
          t.epoch, t.job_id, t.shares_accepted, t.shares_rejected, t.updated_at,
          r.last_seen_at, r.revoked_at
        from rigs r
        left join (
          select
            rig_id,
            max(epoch) as epoch,
            (array_agg(state order by updated_at desc))[1] as state,
            (array_agg(backend order by updated_at desc))[1] as backend,
            max(threads) as threads,
            sum(hashes_per_second::numeric)::text as hashes_per_second,
            case
              when count(distinct coalesce(job_id, '')) = 1 then max(job_id)
              else 'multiple'
            end as job_id,
            sum(shares_accepted)::int as shares_accepted,
            sum(shares_rejected)::int as shares_rejected,
            max(updated_at) as updated_at
          from rig_telemetry
          where updated_at > now() - interval '10 seconds'
          group by rig_id
        ) t on t.rig_id = r.id
        order by r.last_seen_at desc nulls last, r.created_at desc
        limit 200
      `,
    sql<LaneRow[]>`
        select
          t.rig_id::text as rig_id,
          t.lane,
          t.state,
          t.hashes_per_second,
          t.job_id,
          t.updated_at,
          l.identity as lease_identity,
          pji.identity as job_identity,
          pji.job_id as mapped_job_id
        from rig_telemetry t
        left join provider_identity_leases l
          on l.rig_id = t.rig_id::text
         and l.lane = t.lane
         and l.epoch = t.epoch
         and l.expires_at > now()
        left join (
          select distinct on (p.rig_id, p.lane, p.epoch)
            p.rig_id, p.lane, p.epoch, p.identity, p.job_id
          from provider_job_identities p
          join rig_telemetry live
            on live.rig_id::text = p.rig_id
           and live.lane = p.lane
           and live.epoch = p.epoch
          where live.updated_at > now() - interval '10 seconds'
          order by p.rig_id, p.lane, p.epoch,
            (live.job_id is not null and p.job_id = live.job_id) desc,
            p.created_at desc
        ) pji
          on pji.rig_id = t.rig_id::text
         and pji.lane = t.lane
         and pji.epoch = t.epoch
        where t.updated_at > now() - interval '10 seconds'
        order by t.rig_id, t.lane
      `,
    sql<{ epoch: number | null; open: number; cancelled: number }[]>`
        select
          max(epoch)::int as epoch,
          count(*) filter (where cancelled_at is null)::int as open,
          count(*) filter (where cancelled_at is not null)::int as cancelled
        from jobs
      `,
    sql<
      {
        total: number;
        pending: number;
        accepted: number;
        rejected: number;
        stale: number;
        blocked: number;
      }[]
    >`
        select
          count(*)::int as total,
          count(*) filter (where status in ('pending','received','submitting'))::int as pending,
          count(*) filter (where status = 'accepted')::int as accepted,
          count(*) filter (where status = 'rejected')::int as rejected,
          count(*) filter (where status = 'stale')::int as stale,
          count(*) filter (where status = 'blocked')::int as blocked
        from shares
      `,
    sql<{ assignments: number; live: number; qualified: number }[]>`
        select
          count(*)::int as assignments,
          count(*) filter (where live = true)::int as live,
          count(*) filter (where live = true and qualified = true and should_mine_for = true)::int as qualified
        from provider_assignments
      `,
    sql<{ leases: number; active: number }[]>`
        select
          count(*)::int as leases,
          count(*) filter (where expires_at > now())::int as active
        from provider_identity_leases
      `,
  ]);

  const job = jobRows[0];
  const diagnosticEpoch = requestedEpoch ?? job?.epoch ?? null;
  const lanesByRig = new Map<string, OperatorLaneRow[]>();
  for (const row of laneRows) {
    const lanes = lanesByRig.get(row.rig_id) ?? [];
    lanes.push({
      lane: row.lane,
      identity: row.lease_identity ?? row.job_identity ?? null,
      jobId: row.job_id ?? row.mapped_job_id ?? null,
      state: row.state,
      hashesPerSecond: row.hashes_per_second,
      updatedAt: iso(row.updated_at),
    });
    lanesByRig.set(row.rig_id, lanes);
  }

  // Every per-rig read is scoped to one epoch and bounded (latest job per rig,
  // five newest verdicts per rig), so `/v1/admin/status` stays an operator
  // snapshot instead of a table scan of the full share history.
  const [
    nodes,
    lines,
    plans,
    episodes,
    rigNameRows,
    shareStatusRows,
    verdictReasonRows,
    latestVerdictRows,
    lastJobRows,
    submissionStateRows,
    latestSubmissionRows,
  ] = await Promise.all([
    tableCount("engine_nodes"),
    tableCount("engine_lines"),
    tableCount("engine_plans"),
    tableCount("engine_episodes"),
    sql<RigNameRow[]>`
      select distinct r.id::text as rig_id, r.name
      from rigs r
      join provider_job_identities pji on pji.rig_id = r.id::text
      order by r.name
      limit 200
    `,
    sql<ShareStatusCountRow[]>`
      select pji.rig_id, s.status, count(*)::int as count
      from shares s
      join jobs j on j.id = s.job_id
      join provider_job_identities pji on pji.job_id = s.job_id
      where j.epoch = ${diagnosticEpoch}
      group by pji.rig_id, s.status
    `,
    sql<VerdictReasonRow[]>`
      select pji.rig_id, latest.stage, latest.status, latest.reason_code,
        count(*)::int as count
      from (
        select distinct on (v.share_id, v.stage)
          v.share_id, v.stage, v.status, v.reason_code
        from verdicts v
        join shares s on s.id = v.share_id
        join jobs j on j.id = s.job_id
        where j.epoch = ${diagnosticEpoch} and v.reason_code is not null
        order by v.share_id, v.stage, v.revision desc
      ) latest
      join shares s on s.id = latest.share_id
      join provider_job_identities pji on pji.job_id = s.job_id
      group by pji.rig_id, latest.stage, latest.status, latest.reason_code
    `,
    sql<LatestVerdictRow[]>`
      select rig_id, share_id, job_id, stage, status, final, reason_code,
        provider_status, score, shift, created_at
      from (
        select
          pji.rig_id, s.id as share_id, s.job_id, v.stage, v.status, v.final,
          v.reason_code, v.provider_status, v.score::text as score, v.shift,
          v.created_at,
          row_number() over (
            partition by pji.rig_id order by v.created_at desc, v.id desc
          ) as rank
        from verdicts v
        join shares s on s.id = v.share_id
        join jobs j on j.id = s.job_id
        join provider_job_identities pji on pji.job_id = s.job_id
        where j.epoch = ${diagnosticEpoch}
      ) ranked
      where rank <= 5
      order by rig_id, created_at desc
    `,
    sql<LastJobRow[]>`
      select distinct on (pji.rig_id)
        pji.rig_id, j.id as job_id, j.epoch, j.issued_at, j.deadline_at,
        j.cancelled_at, j.cancel_reason
      from provider_job_identities pji
      join jobs j on j.id = pji.job_id
      order by pji.rig_id, j.issued_at desc, pji.created_at desc
    `,
    sql<SubmissionStateRow[]>`
      select pji.rig_id, ps.state, count(*)::int as count
      from provider_submissions ps
      join shares s on s.id = ps.share_id
      join jobs j on j.id = s.job_id
      join provider_job_identities pji on pji.job_id = s.job_id
      where j.epoch = ${diagnosticEpoch}
      group by pji.rig_id, ps.state
    `,
    sql<LatestSubmissionRow[]>`
      select distinct on (pji.rig_id)
        pji.rig_id, ps.state, ps.attempts, ps.provider_status, ps.provider_verdict,
        ps.submitted_at, ps.finalized_at, ps.next_attempt_at, ps.updated_at, ps.last_error
      from provider_submissions ps
      join shares s on s.id = ps.share_id
      join jobs j on j.id = s.job_id
      join provider_job_identities pji on pji.job_id = s.job_id
      where j.epoch = ${diagnosticEpoch}
      order by pji.rig_id, ps.updated_at desc
    `,
  ]);

  const memory = process.memoryUsage();
  const shares = shareRows[0];
  const assignments = assignmentRows[0];
  const leases = leaseRows[0];
  const rigs = rigRows[0];

  return {
    generatedAt: new Date().toISOString(),
    process: {
      pid: process.pid,
      bun: process.versions.bun ?? "unknown",
      uptimeSeconds: Math.floor(process.uptime()),
      memory: {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
        external: memory.external,
      },
    },
    readiness,
    runtime: getMiningRuntimeStatus(),
    observability: readMiningObservability(),
    rigs: {
      total: asInt(rigs?.total),
      active: asInt(rigs?.active),
      revoked: asInt(rigs?.revoked),
      seenLast5m: asInt(rigs?.seen_last_5m),
    },
    telemetry: telemetryRows.map((row) => ({
      rigId: row.rig_id,
      rigName: row.name,
      state: row.state,
      backend: row.backend,
      threads: row.threads,
      hashesPerSecond: row.hashes_per_second,
      epoch: row.epoch,
      jobId: row.job_id,
      accepted: row.shares_accepted,
      rejected: row.shares_rejected,
      updatedAt: iso(row.updated_at),
      lastSeenAt: iso(row.last_seen_at),
      revokedAt: iso(row.revoked_at),
      lanes: lanesByRig.get(row.rig_id) ?? [],
    })),
    jobs: {
      currentEpoch: job?.epoch ?? null,
      open: asInt(job?.open),
      cancelled: asInt(job?.cancelled),
    },
    shares: {
      total: asInt(shares?.total),
      pending: asInt(shares?.pending),
      accepted: asInt(shares?.accepted),
      rejected: asInt(shares?.rejected),
      stale: asInt(shares?.stale),
      blocked: asInt(shares?.blocked),
    },
    provider: {
      assignments: asInt(assignments?.assignments),
      liveAssignments: asInt(assignments?.live),
      qualified: asInt(assignments?.qualified),
      leases: asInt(leases?.leases),
      activeLeases: asInt(leases?.active),
    },
    engine: { nodes, lines, plans, episodes },
    shareDiagnostics: buildShareDiagnostics({
      epoch: diagnosticEpoch,
      rigNames: rigNameRows,
      shareStatuses: shareStatusRows,
      reasons: verdictReasonRows,
      latestVerdicts: latestVerdictRows,
      lastJobs: lastJobRows,
      submissionStates: submissionStateRows,
      latestSubmissions: latestSubmissionRows,
    }),
  };
}
