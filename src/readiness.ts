import journal from "../drizzle/meta/_journal.json" with { type: "json" };
import { isRedisReachable } from "./auth/rate-limit.ts";
import { env } from "./config.ts";
import { sql } from "./db/client.ts";

type CheckStatus = "ok" | "failed" | "not_configured" | "skipped";

export interface ReadinessChecks {
  database: CheckStatus;
  migrations: CheckStatus;
  redis: CheckStatus;
}

export interface ReadinessReport {
  ready: boolean;
  checks: ReadinessChecks;
}

/** Expected `when` values from the committed Drizzle journal. */
export const expectedMigrations: readonly number[] = journal.entries.map((entry) =>
  Number(entry.when),
);

/**
 * A migration set is current only when every committed journal entry is
 * applied and the database does not contain an extra, unknown migration.
 */
export function migrationsAreCurrent(
  expected: readonly number[],
  applied: readonly number[],
): boolean {
  if (applied.length !== expected.length) {
    return false;
  }
  const appliedSet = new Set(applied.map(Number));
  return expected.every((when) => appliedSet.has(Number(when)));
}

export async function assertDatabaseReachable(): Promise<void> {
  try {
    await sql`select 1`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    throw new Error(`Postgres is unreachable at startup: ${reason}`);
  }
}

async function appliedMigrationTimestamps(): Promise<number[]> {
  const rows = await sql<{ created_at: string | number }[]>`
    select created_at
    from drizzle.__drizzle_migrations
    order by id
  `;
  return rows.map((row) => Number(row.created_at));
}

/**
 * Readiness gate for orchestrators. Postgres and the committed migration
 * journal are mandatory; Redis is mandatory once configured because auth
 * rate limiting fails closed without it.
 */
export async function checkReadiness(): Promise<ReadinessReport> {
  const checks: ReadinessChecks = {
    database: "failed",
    migrations: "skipped",
    redis: "not_configured",
  };

  try {
    await sql`select 1`;
    checks.database = "ok";
  } catch {
    checks.database = "failed";
  }

  if (checks.database === "ok") {
    try {
      const applied = await appliedMigrationTimestamps();
      checks.migrations = migrationsAreCurrent(expectedMigrations, applied) ? "ok" : "failed";
    } catch {
      checks.migrations = "failed";
    }
  }

  if (env.REDIS_URL) {
    checks.redis = (await isRedisReachable()) ? "ok" : "failed";
  }

  const ready = checks.database === "ok" && checks.migrations === "ok" && checks.redis !== "failed";

  return { ready, checks };
}
