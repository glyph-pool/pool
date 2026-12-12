import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "uuidv7";

/**
 * One row per crafted candidate the descent worker evaluated before it was
 * submitted. The unique `(identity, epoch, design_hash)` key makes a retried
 * run idempotent: a design already attempted in the epoch is never submitted
 * twice, regardless of how many hits it produced.
 */
export const descentAttempts = pgTable(
  "descent_attempts",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    identity: text("identity").notNull(),
    epoch: integer("epoch").notNull(),
    anchorTick: integer("anchor_tick").notNull(),
    parentTick: integer("parent_tick").notNull(),
    parentIndex: integer("parent_index").notNull(),
    designKind: text("design_kind").notNull(),
    designHash: text("design_hash").notNull(),
    moves: jsonb("moves").notNull(),
    nonce: text("nonce").notNull(),
    claimedScore: integer("claimed_score").notNull(),
    claimedShift: integer("claimed_shift").notNull(),
    providerReference: text("provider_reference"),
    providerStatus: text("provider_status"),
    providerVerdict: text("provider_verdict"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("descent_attempts_identity_epoch_design_unique").on(
      table.identity,
      table.epoch,
      table.designHash,
    ),
    index("descent_attempts_identity_epoch_created_idx").on(
      table.identity,
      table.epoch,
      table.createdAt,
    ),
  ],
);

export type DescentAttemptRow = typeof descentAttempts.$inferSelect;
