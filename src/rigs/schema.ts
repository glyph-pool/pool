import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "uuidv7";
import { user } from "../db/schema.ts";

/**
 * Miner credentials.
 *
 * A rig owns exactly one opaque credential at a time. Only the SHA-256 hash and
 * a short display prefix of that credential are stored; the plaintext is
 * returned once at creation or rotation and cannot be recovered afterwards.
 * Revocation is a tombstone (`revoked_at`) so an operator can audit when a
 * credential stopped working and the unique hash index keeps working rows
 * lookup-safe.
 */
export const rigs = pgTable(
  "rigs",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("rigs_token_hash_unique").on(table.tokenHash),
    index("rigs_user_id_created_at_idx").on(table.userId, table.createdAt),
  ],
);

/**
 * Durable fixed-window counters for sensitive rig operations.
 *
 * A shared Redis limiter is a deployment target, not part of this slice. Postgres
 * is the only durable store available here, so the counters live next to the
 * credentials they protect. Expired windows are pruned opportunistically by the
 * same statement that consumes a slot.
 */
export const rigRateLimits = pgTable(
  "rig_rate_limits",
  {
    key: text("key").primaryKey(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer("count").notNull().default(0),
  },
  (table) => [index("rig_rate_limits_window_start_idx").on(table.windowStart)],
);

export type Rig = typeof rigs.$inferSelect;
export type NewRig = typeof rigs.$inferInsert;
export type RigRateLimit = typeof rigRateLimits.$inferSelect;
