import { sql } from "drizzle-orm";
import { db } from "../db/client.ts";

export interface RateLimitPolicy {
  /** Maximum operations allowed inside one window. */
  limit: number;
  /** Window length in seconds. */
  windowSeconds: number;
}

export const RIG_CREATE_RATE_LIMIT: RateLimitPolicy = { limit: 10, windowSeconds: 3600 };
export const RIG_ROTATE_RATE_LIMIT: RateLimitPolicy = { limit: 20, windowSeconds: 3600 };

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: Date;
  retryAfterSeconds: number;
}

interface RateLimitRow extends Record<string, unknown> {
  count: number;
  window_start: string | Date;
}

/**
 * Consume one slot from a durable fixed-window counter.
 *
 * The whole operation is one atomic statement, so concurrent requests cannot
 * both observe a stale count. If the counter cannot be written the database
 * error propagates and the sensitive endpoint fails closed instead of silently
 * skipping its limit.
 */
export async function consumeRateLimit(
  key: string,
  policy: RateLimitPolicy,
): Promise<RateLimitResult> {
  const rows = await db.execute<RateLimitRow>(sql`
    WITH expired AS (
      DELETE FROM rig_rate_limits
      WHERE window_start < now() - interval '1 day'
    )
    INSERT INTO rig_rate_limits AS limits (key, window_start, count)
    VALUES (${key}, now(), 1)
    ON CONFLICT (key) DO UPDATE SET
      count = CASE
        WHEN limits.window_start <= now() - make_interval(secs => ${policy.windowSeconds})
          THEN 1
        ELSE limits.count + 1
      END,
      window_start = CASE
        WHEN limits.window_start <= now() - make_interval(secs => ${policy.windowSeconds})
          THEN now()
        ELSE limits.window_start
      END
    RETURNING count, window_start
  `);

  const row = rows[0];
  if (!row) {
    throw new Error("rate limit insert returned no row");
  }

  const windowStart = new Date(row.window_start);
  const resetAt = new Date(windowStart.getTime() + policy.windowSeconds * 1000);
  const remaining = Math.max(0, policy.limit - row.count);
  const retryAfterSeconds = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000));

  return {
    allowed: row.count <= policy.limit,
    limit: policy.limit,
    remaining,
    resetAt,
    retryAfterSeconds,
  };
}
