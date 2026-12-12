import {
  bigint,
  boolean,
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
import { rigs } from "../rigs/schema.ts";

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
    lane: integer("lane").notNull().default(0),
    userId: text("user_id").notNull(),
    leasedAt: timestamp("leased_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.identity, table.epoch] })],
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
    lane: integer("lane").notNull().default(0),
    userId: text("user_id").notNull(),
    anchorTick: bigint("anchor_tick", { mode: "number" }).notNull(),
    /** Provider error-count maximum carried in the job; lower scores are better. */
    poolThreshold: numeric("pool_threshold", { precision: 78, scale: 0 }).notNull(),
    /** Selected parent reference; null only for legacy rows. */
    parentTick: bigint("parent_tick", { mode: "number" }),
    parentIndex: bigint("parent_index", { mode: "number" }),
    parentShift: integer("parent_shift"),
    parentDepth: integer("parent_depth"),
    /** Provider task-data shift limit for the job's anchor. */
    taskShiftLimit: integer("task_shift_limit"),
    /** A/B label: how this identity was allocated. */
    allocationPolicy: text("allocation_policy").notNull().default("greedy"),
    /** A/B label: how the parent node was ranked. */
    parentPolicy: text("parent_policy").notNull().default("best"),
    parentAnnSha256: bytea("parent_ann_sha256"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Parent selection reads a job's issued children by identity and epoch.
    index("provider_job_identities_identity_epoch_idx").on(table.identity, table.epoch),
  ],
);

/**
 * Durable provider submission journal.
 *
 * One row per accepted share. The row is written before the network call and
 * survives restarts; `idempotencyKey` is derived from the immutable submission
 * payload and `solutionHash` is unique, so a retry can never create a second
 * provider submission for the same solution. `state` is one of `pending`,
 * `submitting`, `awaiting_verdict`, `accepted_uncommitted`, `accepted`,
 * `rejected`, `duplicate`, `stale`, `failed`, `blocked`, or `final_conflict`.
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
    // The submission worker claims due rows by state and next attempt time.
    index("provider_submissions_state_next_attempt_idx").on(table.state, table.nextAttemptAt),
  ],
);

/**
 * Provider assignment snapshot for the current epoch.
 *
 * The provider owns identity qualification and assignment counts. Persisting
 * the snapshot lets the dashboard report provider truth instead of deriving
 * "qualified" from this pool's accepted shares.
 */
export const providerAssignments = pgTable(
  "provider_assignments",
  {
    identity: text("identity").notNull(),
    epoch: integer("epoch").notNull(),
    live: boolean("live").notNull(),
    qualified: boolean("qualified").notNull(),
    shouldMineFor: boolean("should_mine_for").notNull(),
    node: text("node"),
    priority: integer("priority").notNull(),
    effectiveBcScore: bigint("effective_bc_score", { mode: "number" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.identity, table.epoch] }),
    index("provider_assignments_epoch_qualified_idx").on(table.epoch, table.qualified),
  ],
);

/**
 * Latest miner-reported telemetry for one rig lane. The GPP/1 hashrate frame
 * is rate-limited and advisory; this row is a snapshot, not a time series.
 * A lane is the server-assigned GPU slot; one rig may report several.
 */
export const rigTelemetry = pgTable(
  "rig_telemetry",
  {
    rigId: uuid("rig_id")
      .notNull()
      .references(() => rigs.id, { onDelete: "cascade" }),
    lane: integer("lane").notNull().default(0),
    /** Session that produced the snapshot; null for pre-lane rows. */
    sessionId: text("session_id"),
    epoch: integer("epoch").notNull(),
    sampledAt: timestamp("sampled_at", { withTimezone: true }).notNull(),
    windowMs: integer("window_ms").notNull(),
    hashesPerSecond: text("hashes_per_second").notNull(),
    devices: text("devices").notNull(),
    /** JSON-encoded advisory miner diagnostics (`MinerDetailsPayload`); null when absent. */
    details: text("details"),
    backend: text("backend"),
    threads: integer("threads"),
    jobId: text("job_id"),
    sharesSubmitted: bigint("shares_submitted", { mode: "number" }),
    sharesAccepted: bigint("shares_accepted", { mode: "number" }),
    sharesRejected: bigint("shares_rejected", { mode: "number" }),
    state: text("state"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.rigId, table.lane] }),
    index("rig_telemetry_epoch_idx").on(table.epoch),
    // Lane liveness is read by age; this keeps the aggregate query indexed.
    index("rig_telemetry_updated_at_idx").on(table.updatedAt),
  ],
);

export type RigTelemetryRow = typeof rigTelemetry.$inferSelect;
export type ProviderAssignmentRow = typeof providerAssignments.$inferSelect;
export type ProviderIdentityLeaseRow = typeof providerIdentityLeases.$inferSelect;
export type ProviderJobIdentityRow = typeof providerJobIdentities.$inferSelect;
export type ProviderSubmissionRow = typeof providerSubmissions.$inferSelect;

/**
 * Observed provider tree node state and this pool's own child issuance.
 *
 * The provider tree is authoritative; this table only persists what the pool
 * selected and how many jobs it issued from that parent. A parent is skipped
 * once `max(provider childCount, issuedChildren)` reaches the pool's breadth
 * cap, which keeps one frontier node from consuming the shared epoch budget.
 */
export const providerParentStates = pgTable(
  "provider_parent_states",
  {
    identity: text("identity").notNull(),
    epoch: integer("epoch").notNull(),
    tick: bigint("tick", { mode: "number" }).notNull(),
    index: bigint("index", { mode: "number" }).notNull(),
    score: numeric("score", { precision: 78, scale: 0 }),
    shift: integer("shift"),
    depth: integer("depth"),
    childCount: integer("child_count"),
    anchorTick: bigint("anchor_tick", { mode: "number" }),
    annSha256: bytea("ann_sha256"),
    /** Jobs this pool issued from the parent in this epoch. */
    issuedChildren: integer("issued_children").notNull().default(0),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.identity, table.epoch, table.tick, table.index] }),
    index("provider_parent_states_identity_epoch_shift_idx").on(
      table.identity,
      table.epoch,
      table.shift,
    ),
  ],
);

export type ProviderParentStateRow = typeof providerParentStates.$inferSelect;

/**
 * Durable SSE cursor per provider event feed.
 *
 * The provider replays from `Last-Event-ID`; losing the cursor only causes a
 * fresh snapshot, so a missing row is valid and `cursor` is nullable. Resync
 * (the provider rejects the cursor with 400/404/410) clears it.
 */
export const providerEventCursors = pgTable("provider_event_cursors", {
  feed: text("feed").primaryKey(),
  cursor: text("cursor"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ProviderEventCursorRow = typeof providerEventCursors.$inferSelect;
