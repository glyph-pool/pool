import { and, asc, desc, eq, gte, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  type IdentityRecordRow,
  identityRecordEvents,
  identityRecords,
  providerParentStates,
} from "./schema.ts";

/** A record written from a provider-accepted solution with an on-chain receipt. */
export const IDENTITY_RECORD_SOURCE_ONCHAIN = "provider_onchain";

/** A record inferred from the best observed provider tree node. */
export const IDENTITY_RECORD_SOURCE_PARENT = "provider_parent_state";

/** The tuple a candidate must strictly beat: better shift, or same shift and lower error. */
export interface RecordTuple {
  shift: number;
  error: bigint;
  tick: number;
  index: number;
}

export interface IdentityRecordSnapshot extends RecordTuple {
  identity: string;
  epoch: number;
  source: string;
  onchainTick: number | null;
  onchainIndex: number | null;
  onchainCommittedAt: Date | null;
  updatedAt: Date;
}

export interface RecordGate {
  tuple: RecordTuple | null;
  source: string | null;
}

export interface OnchainRecordInput extends RecordTuple {
  identity: string;
  epoch: number;
  committedAt: Date;
  observedAt?: Date;
}

type RecordDatabase = Pick<Db, "insert" | "select" | "update">;

function snapshot(row: IdentityRecordRow): IdentityRecordSnapshot {
  return {
    identity: row.identity,
    epoch: row.epoch,
    shift: row.shift,
    error: BigInt(row.error),
    tick: row.tick,
    index: row.index,
    source: row.source,
    onchainTick: row.onchainTick,
    onchainIndex: row.onchainIndex,
    onchainCommittedAt: row.onchainCommittedAt,
    updatedAt: row.updatedAt,
  };
}

/** The durable record for an identity/epoch, or null when none is recorded yet. */
export async function readIdentityRecord(
  database: RecordDatabase,
  identity: string,
  epoch: number,
): Promise<IdentityRecordSnapshot | null> {
  const rows = await database
    .select()
    .from(identityRecords)
    .where(and(eq(identityRecords.identity, identity), eq(identityRecords.epoch, epoch)))
    .limit(1);
  const row = rows[0];
  return row ? snapshot(row) : null;
}

/**
 * Best observed provider node: highest shift, then lowest error. The provider
 * tree is authoritative until an on-chain record exists.
 */
export async function readBestParentRecord(
  database: RecordDatabase,
  identity: string,
  epoch: number,
): Promise<RecordTuple | null> {
  const rows = await database
    .select({
      shift: providerParentStates.shift,
      score: providerParentStates.score,
      tick: providerParentStates.tick,
      index: providerParentStates.index,
    })
    .from(providerParentStates)
    .where(
      and(
        eq(providerParentStates.identity, identity),
        eq(providerParentStates.epoch, epoch),
        isNotNull(providerParentStates.shift),
        isNotNull(providerParentStates.score),
      ),
    )
    .orderBy(
      desc(providerParentStates.shift),
      asc(providerParentStates.score),
      asc(providerParentStates.tick),
      asc(providerParentStates.index),
    )
    .limit(1);
  const row = rows[0];
  if (!row || row.shift === null || row.score === null) return null;
  return { shift: row.shift, error: BigInt(row.score), tick: row.tick, index: row.index };
}

/**
 * The tuple a submission must strictly beat. The current record wins; when it
 * is absent the best observed parent state stands in. A null tuple means the
 * identity has no known record and no gate applies.
 */
export async function readRecordGate(
  database: RecordDatabase,
  identity: string,
  epoch: number,
): Promise<RecordGate> {
  const record = await readIdentityRecord(database, identity, epoch);
  if (record) return { tuple: record, source: record.source };
  return {
    tuple: await readBestParentRecord(database, identity, epoch),
    source: IDENTITY_RECORD_SOURCE_PARENT,
  };
}

/**
 * Strict record ordering: a higher shift always wins; at an equal shift the
 * lower error count wins. Equal tuples do not beat the record.
 */
export function beatsRecord(
  candidate: { shift: number; error: bigint },
  record: { shift: number; error: bigint },
): boolean {
  if (candidate.shift !== record.shift) return candidate.shift > record.shift;
  return candidate.error < record.error;
}

/**
 * Advance the record for a provider-accepted on-chain solution and append its
 * history event in one statement pair. Idempotent: a duplicate reconciliation
 * of the same tuple neither rewrites the record nor appends a second event, and
 * a worse late solution never regresses a better record.
 *
 * Returns true when the record advanced.
 */
export async function applyOnchainRecord(
  database: RecordDatabase,
  input: OnchainRecordInput,
): Promise<boolean> {
  const observedAt = input.observedAt ?? new Date();
  const error = input.error.toString();
  const advances = sql`(
    ${identityRecords.shift} < ${input.shift}
    or (
      ${identityRecords.shift} = ${input.shift}
      and (
        ${identityRecords.error} > ${error}::numeric
        or (${identityRecords.error} = ${error}::numeric and ${identityRecords.source}
          <> ${IDENTITY_RECORD_SOURCE_ONCHAIN})
      )
    )
  )`;

  const advanced = await database
    .insert(identityRecords)
    .values({
      identity: input.identity,
      epoch: input.epoch,
      shift: input.shift,
      error,
      tick: input.tick,
      index: input.index,
      source: IDENTITY_RECORD_SOURCE_ONCHAIN,
      onchainTick: input.tick,
      onchainIndex: input.index,
      onchainCommittedAt: input.committedAt,
      updatedAt: observedAt,
    })
    .onConflictDoUpdate({
      target: [identityRecords.identity, identityRecords.epoch],
      set: {
        shift: input.shift,
        error,
        tick: input.tick,
        index: input.index,
        source: IDENTITY_RECORD_SOURCE_ONCHAIN,
        onchainTick: input.tick,
        onchainIndex: input.index,
        onchainCommittedAt: input.committedAt,
        updatedAt: observedAt,
      },
      setWhere: advances,
    })
    .returning({ identity: identityRecords.identity });

  if (advanced.length === 0) return false;

  await database
    .insert(identityRecordEvents)
    .values({
      identity: input.identity,
      epoch: input.epoch,
      shift: input.shift,
      error,
      tick: input.tick,
      index: input.index,
      source: IDENTITY_RECORD_SOURCE_ONCHAIN,
      createdAt: observedAt,
    })
    .onConflictDoNothing();

  return true;
}

/** Record events in the window; the dashboard divides this by its width. */
export async function countRecordEventsSince(
  database: RecordDatabase,
  since: Date,
  epoch: number | null = null,
): Promise<number> {
  const rows = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(identityRecordEvents)
    .where(
      epoch === null
        ? gte(identityRecordEvents.createdAt, since)
        : and(gte(identityRecordEvents.createdAt, since), eq(identityRecordEvents.epoch, epoch)),
    );
  return Number(rows[0]?.count ?? 0);
}
