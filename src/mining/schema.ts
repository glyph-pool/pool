import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "uuidv7";

/**
 * Postgres `bytea`. Drizzle has no first-class binary column; the app works
 * with Uint8Array and postgres.js exchanges Buffer values.
 */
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
 * Durable GPP/1 jobs. A job is immutable for its lifetime; a changed anchor,
 * parent, task or threshold is a new job row.
 */
export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    epoch: bigint("epoch", { mode: "number" }).notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    anchorTick: bigint("anchor_tick", { mode: "number" }).notNull(),
    anchorDigest: bytea("anchor_digest").notNull(),
    /** bpp9000 identity public key, not the epoch mining seed. */
    seed: bytea("seed").notNull(),
    parentTick: bigint("parent_tick", { mode: "number" }).notNull(),
    parentIndex: bigint("parent_index", { mode: "number" }).notNull(),
    parentScore: numeric("parent_score", { precision: 78, scale: 0 }).notNull(),
    /** Parent's achieved shift; 0 for the virtual root and legacy rows. */
    parentShift: integer("parent_shift").notNull().default(0),
    /** Nulled by retention after `ANN_RETENTION_DAYS`; the job row is kept. */
    parentAnn: bytea("parent_ann"),
    annSha256: bytea("ann_sha256").notNull(),
    taskTopologyHash: bytea("task_topology_hash").notNull(),
    taskDataHash: bytea("task_data_hash").notNull(),
    artifactUrl: text("artifact_url").notNull(),
    artifactSha256: bytea("artifact_sha256").notNull(),
    artifactSize: bigint("artifact_size", { mode: "number" }).notNull(),
    thresholdPool: numeric("threshold_pool", { precision: 78, scale: 0 }).notNull(),
    thresholdNetwork: numeric("threshold_network", { precision: 78, scale: 0 }).notNull(),
    nonceMin: numeric("nonce_min", { precision: 20, scale: 0 }).notNull(),
    nonceMax: numeric("nonce_max", { precision: 20, scale: 0 }).notNull(),
    algorithmId: text("algorithm_id").notNull(),
    algorithmVersion: text("algorithm_version").notNull(),
    epochPhase: text("epoch_phase").notNull(),
    epochStartsAt: timestamp("epoch_starts_at", { withTimezone: true }).notNull(),
    epochEndsAt: timestamp("epoch_ends_at", { withTimezone: true }).notNull(),
    payloadHash: bytea("payload_hash").notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    /** When a successor replaced this job; shares are still accepted through grace. */
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    /** End of the old-job grace window; `min(superseded_at + grace, deadline_at)`. */
    graceUntil: timestamp("grace_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Ledger credit scans and admin aggregates select one epoch across all users.
    index("jobs_epoch_idx").on(table.epoch),
    index("jobs_deadline_idx").on(table.deadlineAt),
    check("jobs_deadline_check", sql`${table.deadlineAt} > ${table.issuedAt}`),
    check("jobs_nonce_range_check", sql`${table.nonceMax} >= ${table.nonceMin}`),
  ],
);

/**
 * Durable shares. `(user_id, client_share_id)` is the idempotency key and
 * `(job_id, solution_hash)` is the work identity. The uint64 `nonce` is only a
 * search-index hint, never the full Qubic nonce.
 */
export const shares = pgTable(
  "shares",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "restrict" }),
    userId: text("user_id").notNull(),
    clientShareId: uuid("client_share_id").notNull(),
    /** Search-index range validation hint; never the full Qubic nonce. */
    nonce: numeric("nonce", { precision: 20, scale: 0 }).notNull(),
    /** bpp9000: the full 32-byte Qubic nonce. */
    solution: bytea("solution").notNull(),
    solutionHash: bytea("solution_hash").notNull(),
    score: numeric("score", { precision: 78, scale: 0 }),
    /** Child shift from the scorer; null for legacy rows. */
    shift: integer("shift"),
    /** Parent network's error count re-rated on this share's task data. */
    parentScore: numeric("parent_score", { precision: 78, scale: 0 }),
    /** Parent shift the scorer used for that re-rating. */
    parentShift: integer("parent_shift"),
    status: text("status").notNull(),
    final: boolean("final").notNull().default(false),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("shares_user_client_share_unique").on(table.userId, table.clientShareId),
    // Dedup is by the full solution bytes, not the uint64 search-index hint.
    uniqueIndex("shares_job_solution_unique").on(table.jobId, table.solutionHash),
    index("shares_user_received_idx").on(table.userId, table.receivedAt),
    // Retention scans by receipt age independent of user/final state.
    index("shares_received_at_idx").on(table.receivedAt),
    // The submission worker scans unresolved shares in receipt order; the
    // per-user index cannot serve that global scan.
    index("shares_unresolved_received_idx").on(table.receivedAt).where(sql`${table.final} = false`),
    index("shares_job_idx").on(table.jobId),
    // bpp9000 shares always carry the full 32-byte Qubic nonce.
    check("shares_solution_size_check", sql`octet_length(${table.solution}) = 32`),
  ],
);

/** Append-only verdicts; revisions are retained, the latest revision wins. */
export const verdicts = pgTable(
  "verdicts",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    shareId: uuid("share_id")
      .notNull()
      .references(() => shares.id, { onDelete: "cascade" }),
    stage: text("stage").notNull(),
    status: text("status").notNull(),
    final: boolean("final").notNull(),
    reasonCode: text("reason_code"),
    score: numeric("score", { precision: 78, scale: 0 }),
    shift: integer("shift"),
    credit: numeric("credit", { precision: 78, scale: 0 }),
    providerStatus: text("provider_status"),
    providerReference: text("provider_reference"),
    duplicate: boolean("duplicate").notNull().default(false),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("verdicts_share_stage_revision_unique").on(
      table.shareId,
      table.stage,
      table.revision,
    ),
    index("verdicts_share_created_idx").on(table.shareId, table.createdAt),
    index("verdicts_created_at_idx").on(table.createdAt),
  ],
);

/**
 * Durable share-verification queue. One row per accepted share; workers claim
 * with `for update skip locked` and hold a lease token while scoring. `task` is
 * `encodeShareTask` output, kept as text so the queue can dead-letter a row it
 * cannot decode.
 */
export const shareQueue = pgTable(
  "share_queue",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    task: text("task").notNull(),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    claimToken: uuid("claim_token"),
    deadAt: timestamp("dead_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The claim scan only ever looks at live rows in availability order.
    index("share_queue_claim_idx").on(table.availableAt).where(sql`${table.deadAt} is null`),
  ],
);

/** Content-addressed task artifacts served by `GET /v1/tasks/:sha256`. */
export const taskArtifacts = pgTable(
  "task_artifacts",
  {
    sha256: text("sha256").primaryKey(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    content: bytea("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("task_artifacts_created_at_idx").on(table.createdAt)],
);

export type JobRow = typeof jobs.$inferSelect;
export type ShareRow = typeof shares.$inferSelect;
export type VerdictRow = typeof verdicts.$inferSelect;
export type ShareQueueRow = typeof shareQueue.$inferSelect;
export type TaskArtifactRow = typeof taskArtifacts.$inferSelect;
