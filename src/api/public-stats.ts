import { sql } from "../db/client.ts";
import { readMiningMetrics } from "../mining/admin.ts";

export interface PublicPoolStats {
  /** Newest persisted job epoch, or null when the pool has never issued a job. */
  epoch: number | null;
  jobs: number;
  shares: {
    total: number;
    accepted: number;
    pending: number;
    rejected: number;
    blocked: number;
  };
  qualifiedIdentities: number;
  /** Persisted profile and non-revoked rig counts; never a live-session guess. */
  miners: {
    profiles: number;
    rigs: number;
  };
  generatedAt: string;
}

type EpochRow = { epoch: number | null };
type MinerCountRow = { profiles: number; rigs: number };

/**
 * Real persisted aggregates for the public stats page.
 *
 * Hashrate and live worker counts are not persisted anywhere in this runtime,
 * so they are omitted rather than estimated. A pool with no jobs reports
 * `epoch: null` and zero counts instead of an invented epoch 0.
 */
export async function readPublicStats(now = new Date()): Promise<PublicPoolStats> {
  const [epochRows, minerRows] = await Promise.all([
    sql<EpochRow[]>`select max(epoch)::int as epoch from jobs`,
    sql<MinerCountRow[]>`
      select
        (select count(*) from miners)::int as profiles,
        (select count(*) from rigs where revoked_at is null)::int as rigs
    `,
  ]);

  const epoch = epochRows[0]?.epoch ?? null;
  const counts =
    epoch === null
      ? {
          jobs: 0,
          shares: 0,
          accepted: 0,
          pending: 0,
          rejected: 0,
          blocked: 0,
          qualifiedIdentities: 0,
        }
      : await readMiningMetrics(epoch);

  return {
    epoch,
    jobs: counts.jobs,
    shares: {
      total: counts.shares,
      accepted: counts.accepted,
      pending: counts.pending,
      rejected: counts.rejected,
      blocked: counts.blocked,
    },
    qualifiedIdentities: counts.qualifiedIdentities,
    miners: {
      profiles: Number(minerRows[0]?.profiles ?? 0),
      rigs: Number(minerRows[0]?.rigs ?? 0),
    },
    generatedAt: now.toISOString(),
  };
}
