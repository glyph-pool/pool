import {
  bigint,
  customType,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { jobs, shares } from "../mining/schema.ts";

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
  fromDriver(value: Buffer) {
    return new Uint8Array(value);
  },
  toDriver(value: Uint8Array) {
    return Buffer.from(value);
  },
});

/**
 * Epoch-scoped identity leases.
 *
 * A provider identity may be mined by at most one rig at a time. The primary
 * key makes that a database guarantee, not an application convention. A lease
 * is refreshed by the owning rig and expires when the rig stops asking, so a
 * restarted process can take it over without operator action.
 */
export const providerIdentityLeases = pgTable(
  "provider_identity_leases",
  {
    identity: text("identity").notNull(),
    epoch: integer("epoch").notNull(),
    rigId: text("rig_id").notNull(),
    userId: text("user_id").notNull(),
    leasedAt: timestamp("leased_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.identity, table.epoch] }),
    index("provider_identity_leases_rig_epoch_idx").on(table.rigId, table.epoch),
    index("provider_identity_leases_expires_idx").on(table.expiresAt),
  ],
);

/**
 * `jobId -> provider identity` mapping.
 *
 * GPP/1 jobs do not carry a provider identity. The submission worker needs the
 * exact identity whose root ANN and seed produced a job, so the mapping is
 * persisted with the job rather than reconstructed from provider state.
 */
export const providerJobIdentities = pgTable(
  "provider_job_identities",
  {
    jobId: text("job_id")
      .primaryKey()
      .references(() => jobs.id, { onDelete: "restrict" }),
    identity: text("identity").notNull(),
    epoch: integer("epoch").notNull(),
    rigId: text("rig_id").notNull(),
    userId: text("user_id").notNull(),
    anchorTick: bigint("anchor_tick", { mode: "number" }).notNull(),
    /** Provider error-count maximum carried in the job; lower scores are better. */
    poolThreshold: numeric("pool_threshold", { precision: 78, scale: 0 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("provider_job_identities_identity_epoch_idx").on(table.identity, table.epoch),
    index("provider_job_identities_rig_idx").on(table.rigId),
  ],
);

/**
 * Durable provider submission journal.
 *
 * One row per accepted share. The row is written before the network call and
 * survives restarts; `idempotencyKey` is derived from the immutable submission
 * payload and `solutionHash` is unique, so a retry can never create a second
 * provider submission for the same solution. `state` is one of `pending`,
 * `submitting`, `awaiting_verdict`, `accepted`, `rejected`, `duplicate`,
 * `stale`, `failed`, or `blocked`.
 */
export const providerSubmissions = pgTable(
  "provider_submissions",
  {
    shareId: uuid("share_id")
      .primaryKey()
      .references(() => shares.id, { onDelete: "cascade" }),
    jobId: text("job_id").notNull(),
    identity: text("identity").notNull(),
    epoch: integer("epoch").notNull(),
    solutionHash: bytea("solution_hash").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    state: text("state").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lastError: text("last_error"),
    providerStatus: text("provider_status"),
    providerVerdict: text("provider_verdict"),
    providerReference: text("provider_reference"),
    providerScore: numeric("provider_score", { precision: 78, scale: 0 }),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("provider_submissions_idempotency_key_unique").on(table.idempotencyKey),
    uniqueIndex("provider_submissions_solution_hash_unique").on(table.solutionHash),
    index("provider_submissions_state_next_attempt_idx").on(table.state, table.nextAttemptAt),
    index("provider_submissions_job_idx").on(table.jobId),
  ],
);

export type ProviderIdentityLeaseRow = typeof providerIdentityLeases.$inferSelect;
export type ProviderJobIdentityRow = typeof providerJobIdentities.$inferSelect;
export type ProviderSubmissionRow = typeof providerSubmissions.$inferSelect;
