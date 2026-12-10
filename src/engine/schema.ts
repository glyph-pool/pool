import {
  bigint,
  bigserial,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/** One provider identity the engine is allowed to descend. */
export const engineIdentities = pgTable("engine_identities", {
  name: text("name").primaryKey(),
  providerIdentity: text("provider_identity").notNull(),
  priority: integer("priority").notNull().default(1),
  weight: doublePrecision("weight").notNull().default(1),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Verified networks. Only a replayed child is ever inserted. */
export const engineNodes = pgTable(
  "engine_nodes",
  {
    id: text("id").primaryKey(),
    identity: text("identity").notNull(),
    parent: text("parent"),
    seed: text("seed"),
    params: jsonb("params").notNull().default({}),
    error: doublePrecision("error").notNull(),
    line: text("line"),
    depth: integer("depth").notNull().default(0),
    payload: text("payload").notNull(),
    chainRef: text("chain_ref"),
    silentWalks: bigint("silent_walks", { mode: "number" }).notNull().default(0),
    tags: text("tags").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("engine_nodes_identity_error_idx").on(table.identity, table.error),
    index("engine_nodes_line_idx").on(table.line),
  ],
);

/** A line is a lane plus a current tip. */
export const engineLines = pgTable(
  "engine_lines",
  {
    id: text("id").primaryKey(),
    identity: text("identity").notNull(),
    kind: text("kind").notNull(),
    start: text("start").notNull(),
    tip: text("tip").notNull(),
    state: text("state").notNull().default("active"),
    variant: jsonb("variant"),
    note: text("note").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastGainAt: timestamp("last_gain_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("engine_lines_identity_state_idx").on(table.identity, table.state)],
);

export const enginePlans = pgTable(
  "engine_plans",
  {
    id: text("id").primaryKey(),
    identity: text("identity").notNull(),
    start: text("start").notNull(),
    steps: jsonb("steps").notNull().default([]),
    predicted: jsonb("predicted").notNull().default([]),
    final: doublePrecision("final"),
    state: text("state").notNull().default("stashed"),
    note: text("note").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("engine_plans_state_idx").on(table.state)],
);

export const engineEpisodes = pgTable("engine_episodes", {
  identity: text("identity").primaryKey(),
  cause: text("cause").notNull(),
  rung: integer("rung").notNull().default(0),
  rungAt: timestamp("rung_at", { withTimezone: true }).notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  bestAtStart: doublePrecision("best_at_start"),
});

export const engineEvents = pgTable(
  "engine_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    kind: text("kind").notNull(),
    identity: text("identity"),
    text: text("text").notNull(),
  },
  (table) => [index("engine_events_at_idx").on(table.at)],
);

/** Current rig-to-lane assignment; the GPP gateway reads the lane for a rig. */
export const engineWorkers = pgTable("engine_workers", {
  rigId: text("rig_id").primaryKey(),
  lane: text("lane").notNull().default("idle"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
