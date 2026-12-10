/**
 * Operator snapshot. One admin-only read of every runtime surface we own:
 * process, database/redis, provider, scorer, gateway, rigs, telemetry, jobs,
 * shares, assignments and the engine tables when they exist.
 */
import { sql } from "../db/client.ts";
import { checkReadiness, type ReadinessReport } from "../readiness.ts";
import { getMiningRuntimeStatus, readMiningObservability, type MiningRuntimeStatus } from "./status.ts";

export interface OperatorProcess {
  pid: number;
  bun: string;
  uptimeSeconds: number;
  memory: { rss: number; heapUsed: number; heapTotal: number; external: number };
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
}

export interface OperatorStatus {
  generatedAt: string;
  process: OperatorProcess;
  readiness: ReadinessReport;
  runtime: MiningRuntimeStatus;
  observability: ReturnType<typeof readMiningObservability>;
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

export async function readOperatorStatus(): Promise<OperatorStatus> {
  const [readiness, rigRows, telemetryRows, jobRows, shareRows, assignmentRows, leaseRows] =
    await Promise.all([
      checkReadiness(),
      sql<{
        total: number;
        active: number;
        revoked: number;
        seen_last_5m: number;
      }[]>`
        select
          count(*)::int as total,
          count(*) filter (where revoked_at is null)::int as active,
          count(*) filter (where revoked_at is not null)::int as revoked,
          count(*) filter (where last_seen_at > now() - interval '5 minutes')::int as seen_last_5m
        from rigs
      `,
      sql<{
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
      }[]>`
        select
          r.id as rig_id, r.name, t.state, t.backend, t.threads, t.hashes_per_second,
          t.epoch, t.job_id, t.shares_accepted, t.shares_rejected, t.updated_at,
          r.last_seen_at, r.revoked_at
        from rigs r
        left join rig_telemetry t on t.rig_id = r.id
        order by r.last_seen_at desc nulls last, r.created_at desc
        limit 200
      `,
      sql<{ epoch: number | null; open: number; cancelled: number }[]>`
        select
          max(epoch)::int as epoch,
          count(*) filter (where cancelled_at is null)::int as open,
          count(*) filter (where cancelled_at is not null)::int as cancelled
        from jobs
      `,
      sql<{
        total: number;
        pending: number;
        accepted: number;
        rejected: number;
        stale: number;
        blocked: number;
      }[]>`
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

  const [nodes, lines, plans, episodes] = await Promise.all([
    tableCount("engine_nodes"),
    tableCount("engine_lines"),
    tableCount("engine_plans"),
    tableCount("engine_episodes"),
  ]);

  const memory = process.memoryUsage();
  const job = jobRows[0];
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
  };
}
