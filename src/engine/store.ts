/** Postgres persistence for the engine domain. */
import { and, asc, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import {
  engineEpisodes,
  engineEvents,
  engineIdentities,
  engineLines,
  engineNodes,
  enginePlans,
  engineWorkers,
} from "./schema.ts";
import type { DoctorEpisode } from "./types.ts";
import type { LineStore, Seed, WalkerLine, WalkerNode } from "./walker.ts";

export interface EngineIdentityRow {
  name: string;
  providerIdentity: string;
  priority: number;
  weight: number;
  enabled: boolean;
}

export interface EnginePlanRow {
  id: string;
  identity: string;
  start: string;
  steps: unknown[];
  predicted: number[];
  final: number | null;
  state: string;
  note: string;
  createdAt: Date;
}

function tags(value: string): string[] {
  return value.split(",").filter((entry) => entry.length > 0);
}

/**
 * Seeds are content addresses over `(identity, parent, seed, params)`, so the
 * number/string distinction has to survive a reload: `1` and `"1"` replay to
 * different children. Store the JSON form and read it back typed.
 */
function encodeSeed(seed: Seed | null): string | null {
  return seed === null ? null : JSON.stringify(seed);
}

function decodeSeed(value: string | null): Seed | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "number" || typeof parsed === "string") return parsed;
  } catch {
    // Rows written before the seed was typed stored the raw string.
  }
  return value;
}

function mapNode(row: typeof engineNodes.$inferSelect): WalkerNode {
  return {
    id: row.id,
    identity: row.identity,
    parent: row.parent,
    seed: decodeSeed(row.seed),
    params: (row.params ?? {}) as Record<string, unknown>,
    error: row.error,
    line: row.line,
    depth: row.depth,
    payload: row.payload,
    chainRef: row.chainRef,
    silentWalks: row.silentWalks,
    tags: tags(row.tags),
  };
}

function mapLine(row: typeof engineLines.$inferSelect): WalkerLine {
  return {
    id: row.id,
    identity: row.identity,
    kind: row.kind === "root" ? "root" : "walk",
    start: row.start,
    tip: row.tip,
    state: row.state === "retired" || row.state === "exhausted" ? row.state : "active",
    variant: row.variant,
    note: row.note,
  };
}

export class EngineStore implements LineStore {
  async line(id: string): Promise<WalkerLine | null> {
    const rows = await db.select().from(engineLines).where(eq(engineLines.id, id)).limit(1);
    return rows[0] ? mapLine(rows[0]) : null;
  }

  async node(id: string): Promise<WalkerNode | null> {
    const rows = await db.select().from(engineNodes).where(eq(engineNodes.id, id)).limit(1);
    return rows[0] ? mapNode(rows[0]) : null;
  }

  async addNode(input: Parameters<LineStore["addNode"]>[0]): Promise<WalkerNode> {
    const parent = input.parent ? await this.node(input.parent) : null;
    const rows = await db
      .insert(engineNodes)
      .values({
        id: input.id,
        identity: input.identity,
        parent: input.parent,
        seed: encodeSeed(input.seed),
        params: input.params,
        error: input.error,
        line: input.line,
        depth: parent ? parent.depth + 1 : 0,
        payload: input.payload,
        chainRef: input.chainRef,
        tags: (input.tags ?? []).join(","),
      })
      .onConflictDoNothing({ target: engineNodes.id })
      .returning();
    const row =
      rows[0] ??
      (await db.select().from(engineNodes).where(eq(engineNodes.id, input.id)).limit(1))[0];
    if (!row) throw new Error(`engine node ${input.id} was not persisted`);
    return mapNode(row);
  }

  async setLine(id: string, patch: Partial<WalkerLine>): Promise<void> {
    const values: Partial<typeof engineLines.$inferInsert> = {};
    if (patch.kind !== undefined) values.kind = patch.kind;
    if (patch.start !== undefined) values.start = patch.start;
    if (patch.tip !== undefined) values.tip = patch.tip;
    if (patch.state !== undefined) values.state = patch.state;
    if (patch.variant !== undefined) values.variant = patch.variant;
    if (patch.note !== undefined) values.note = patch.note;
    if (patch.tip !== undefined) values.lastGainAt = new Date();
    if (Object.keys(values).length === 0) return;
    await db.update(engineLines).set(values).where(eq(engineLines.id, id));
  }

  async setNodeSilentWalks(id: string, walks: number): Promise<void> {
    await db.update(engineNodes).set({ silentWalks: walks }).where(eq(engineNodes.id, id));
  }

  async tagNode(id: string, tag: string): Promise<void> {
    await db
      .update(engineNodes)
      .set({
        tags: sql`case
          when (',' || ${engineNodes.tags} || ',') like ${`%,${tag},%`} then ${engineNodes.tags}
          when ${engineNodes.tags} = '' then ${tag}
          else ${engineNodes.tags} || ',' || ${tag}
        end`,
      })
      .where(eq(engineNodes.id, id));
  }

  async nodesBelow(
    identity: string,
    line: string,
    maxError: number,
    excludeTag: string,
  ): Promise<WalkerNode[]> {
    const rows = await db
      .select()
      .from(engineNodes)
      .where(
        and(
          eq(engineNodes.identity, identity),
          eq(engineNodes.line, line),
          sql`${engineNodes.error} <= ${maxError}`,
          sql`(',' || ${engineNodes.tags} || ',') not like ${`%,${excludeTag},%`}`,
        ),
      )
      .orderBy(asc(engineNodes.error))
      .limit(1);
    return rows.map(mapNode);
  }

  async event(kind: string, identity: string | null, text: string): Promise<void> {
    await db.insert(engineEvents).values({ kind, identity, text });
  }

  async addLine(input: {
    id: string;
    identity: string;
    kind: "walk" | "root";
    start: string;
    variant: unknown;
    note?: string;
  }): Promise<WalkerLine> {
    const rows = await db
      .insert(engineLines)
      .values({
        id: input.id,
        identity: input.identity,
        kind: input.kind,
        start: input.start,
        tip: input.start,
        state: "active",
        variant: input.variant,
        note: input.note ?? "",
      })
      .onConflictDoUpdate({
        target: engineLines.id,
        set: {
          state: "active",
          kind: input.kind,
          start: input.start,
          tip: input.start,
          variant: input.variant,
          note: input.note ?? "",
          createdAt: new Date(),
          lastGainAt: new Date(),
        },
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error(`engine line ${input.id} was not persisted`);
    return mapLine(row);
  }

  async lines(identity?: string): Promise<WalkerLine[]> {
    const rows = identity
      ? await db
          .select()
          .from(engineLines)
          .where(and(eq(engineLines.identity, identity), eq(engineLines.state, "active")))
          .orderBy(asc(engineLines.createdAt))
      : await db
          .select()
          .from(engineLines)
          .where(eq(engineLines.state, "active"))
          .orderBy(asc(engineLines.createdAt));
    return rows.map(mapLine);
  }

  /** Every line for the identity, retired included: the next id's sequence. */
  async countLines(identity: string): Promise<number> {
    const rows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(engineLines)
      .where(eq(engineLines.identity, identity));
    return rows[0]?.count ?? 0;
  }

  async bestNode(identity: string, rootOnly = false): Promise<WalkerNode | null> {
    const rows = await db
      .select()
      .from(engineNodes)
      .where(
        and(eq(engineNodes.identity, identity), ...(rootOnly ? [isNull(engineNodes.parent)] : [])),
      )
      .orderBy(asc(engineNodes.error), asc(engineNodes.createdAt))
      .limit(1);
    return rows[0] ? mapNode(rows[0]) : null;
  }

  async lowest(identity: string, limit: number): Promise<WalkerNode[]> {
    const rows = await db
      .select()
      .from(engineNodes)
      .where(eq(engineNodes.identity, identity))
      .orderBy(asc(engineNodes.error))
      .limit(limit);
    return rows.map(mapNode);
  }

  async ancestors(id: string, limit: number): Promise<WalkerNode[]> {
    const out: WalkerNode[] = [];
    let current = await this.node(id);
    while (current?.parent && out.length < limit) {
      const parent = await this.node(current.parent);
      if (!parent) break;
      out.push(parent);
      current = parent;
    }
    return out;
  }

  async identities(): Promise<EngineIdentityRow[]> {
    const rows = await db
      .select()
      .from(engineIdentities)
      .where(eq(engineIdentities.enabled, true))
      .orderBy(desc(engineIdentities.priority), desc(engineIdentities.weight));
    return rows.map((row) => ({
      name: row.name,
      providerIdentity: row.providerIdentity,
      priority: row.priority,
      weight: row.weight,
      enabled: row.enabled,
    }));
  }

  async upsertIdentity(input: {
    name: string;
    providerIdentity: string;
    priority: number;
    weight: number;
  }): Promise<void> {
    await db
      .insert(engineIdentities)
      .values({ ...input, enabled: true })
      .onConflictDoUpdate({
        target: engineIdentities.name,
        set: {
          providerIdentity: input.providerIdentity,
          priority: input.priority,
          weight: input.weight,
          enabled: true,
          updatedAt: new Date(),
        },
      });
  }

  async episode(identity: string): Promise<DoctorEpisode | null> {
    const rows = await db
      .select()
      .from(engineEpisodes)
      .where(eq(engineEpisodes.identity, identity))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      cause: row.cause,
      rung: row.rung,
      rungAt: row.rungAt.getTime(),
      startedAt: row.startedAt.getTime(),
      bestAtStart: row.bestAtStart,
    };
  }

  async saveEpisode(identity: string, episode: DoctorEpisode): Promise<void> {
    await db
      .insert(engineEpisodes)
      .values({
        identity,
        cause: episode.cause,
        rung: episode.rung,
        rungAt: new Date(episode.rungAt),
        startedAt: new Date(episode.startedAt),
        bestAtStart: episode.bestAtStart,
      })
      .onConflictDoUpdate({
        target: engineEpisodes.identity,
        set: {
          cause: episode.cause,
          rung: episode.rung,
          rungAt: new Date(episode.rungAt),
          startedAt: new Date(episode.startedAt),
          bestAtStart: episode.bestAtStart,
        },
      });
  }

  async clearEpisode(identity: string): Promise<void> {
    await db.delete(engineEpisodes).where(eq(engineEpisodes.identity, identity));
  }

  async addPlan(input: {
    id: string;
    identity: string;
    start: string;
    steps: unknown[];
    predicted: number[];
    final: number | null;
    state: string;
    note: string;
  }): Promise<void> {
    await db.insert(enginePlans).values(input).onConflictDoNothing({ target: enginePlans.id });
  }

  async plans(state?: string): Promise<EnginePlanRow[]> {
    const rows = state
      ? await db
          .select()
          .from(enginePlans)
          .where(eq(enginePlans.state, state))
          .orderBy(asc(enginePlans.final))
      : await db.select().from(enginePlans).orderBy(desc(enginePlans.createdAt));
    return rows.map((row) => ({
      id: row.id,
      identity: row.identity,
      start: row.start,
      steps: (row.steps ?? []) as unknown[],
      predicted: (row.predicted ?? []) as number[],
      final: row.final,
      state: row.state,
      note: row.note,
      createdAt: row.createdAt,
    }));
  }

  async setPlanState(id: string, state: string, note?: string): Promise<void> {
    await db
      .update(enginePlans)
      .set({ state, ...(note === undefined ? {} : { note }) })
      .where(eq(enginePlans.id, id));
  }

  async workers(): Promise<{ id: string; lane: string }[]> {
    const rows = await db.select().from(engineWorkers);
    return rows.map((row) => ({ id: row.rigId, lane: row.lane }));
  }

  async assignWorker(rigId: string, lane: string): Promise<void> {
    await db
      .insert(engineWorkers)
      .values({ rigId, lane })
      .onConflictDoUpdate({ target: engineWorkers.rigId, set: { lane, updatedAt: new Date() } });
  }

  async recentEvents(
    limit = 100,
  ): Promise<{ at: Date; kind: string; identity: string | null; text: string }[]> {
    return db.select().from(engineEvents).orderBy(desc(engineEvents.id)).limit(limit);
  }

  async staleLines(cutoff: Date): Promise<WalkerLine[]> {
    const rows = await db
      .select()
      .from(engineLines)
      .where(and(eq(engineLines.state, "active"), lt(engineLines.lastGainAt, cutoff)));
    return rows.map(mapLine);
  }

  async liveNodesSince(cutoff: Date): Promise<WalkerNode[]> {
    const rows = await db
      .select()
      .from(engineNodes)
      .where(gt(engineNodes.createdAt, cutoff))
      .orderBy(desc(engineNodes.createdAt))
      .limit(500);
    return rows.map(mapNode);
  }
}
