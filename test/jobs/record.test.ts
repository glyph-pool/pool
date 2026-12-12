import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import {
  applyOnchainRecord,
  beatsRecord,
  IDENTITY_RECORD_SOURCE_ONCHAIN,
  readBestParentRecord,
  readIdentityRecord,
  readRecordGate,
} from "../../src/jobs/record.ts";
import {
  identityRecordEvents,
  identityRecords,
  providerParentStates,
} from "../../src/jobs/schema.ts";

const identities: string[] = [];

function newIdentity(): string {
  const identity = `record-test-${crypto.randomUUID()}`;
  identities.push(identity);
  return identity;
}

const epoch = 987_654;

afterEach(async () => {
  for (const identity of identities.splice(0)) {
    await db.delete(identityRecordEvents).where(eq(identityRecordEvents.identity, identity));
    await db.delete(identityRecords).where(eq(identityRecords.identity, identity));
    await db.delete(providerParentStates).where(eq(providerParentStates.identity, identity));
  }
});

describe("identity record authority", () => {
  it("advances the record once and appends one event per tuple", async () => {
    const identity = newIdentity();
    const committedAt = new Date("2026-12-12T10:00:00.000Z");
    const input = {
      identity,
      epoch,
      shift: 1,
      error: 4_100n,
      tick: 93_225_929,
      index: 1,
      committedAt,
      observedAt: new Date("2026-12-12T10:00:01.000Z"),
    };

    await expect(applyOnchainRecord(db, input)).resolves.toBe(true);
    await expect(applyOnchainRecord(db, input)).resolves.toBe(false);

    const record = await readIdentityRecord(db, identity, epoch);
    expect(record).toMatchObject({
      identity,
      epoch,
      shift: 1,
      error: 4_100n,
      tick: 93_225_929,
      index: 1,
      source: IDENTITY_RECORD_SOURCE_ONCHAIN,
      onchainTick: 93_225_929,
      onchainIndex: 1,
      onchainCommittedAt: committedAt,
    });

    const events = await db
      .select()
      .from(identityRecordEvents)
      .where(eq(identityRecordEvents.identity, identity));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ shift: 1, error: "4100", tick: 93_225_929, index: 1 });
  });

  it("never regresses to a worse tuple", async () => {
    const identity = newIdentity();
    const base = {
      identity,
      epoch,
      committedAt: new Date("2026-12-12T10:00:00.000Z"),
    };
    await expect(
      applyOnchainRecord(db, { ...base, shift: 2, error: 4_000n, tick: 10, index: 1 }),
    ).resolves.toBe(true);
    await expect(
      applyOnchainRecord(db, { ...base, shift: 1, error: 3_000n, tick: 11, index: 1 }),
    ).resolves.toBe(false);
    await expect(
      applyOnchainRecord(db, { ...base, shift: 2, error: 4_100n, tick: 12, index: 1 }),
    ).resolves.toBe(false);

    expect(await readIdentityRecord(db, identity, epoch)).toMatchObject({
      shift: 2,
      error: 4_000n,
      tick: 10,
    });
  });

  it("falls back to the best observed parent node when no record exists", async () => {
    const identity = newIdentity();
    await db.insert(providerParentStates).values([
      {
        identity,
        epoch,
        tick: 20,
        index: 1,
        score: "500",
        shift: 2,
        observedAt: new Date("2026-12-12T10:00:00.000Z"),
        updatedAt: new Date("2026-12-12T10:00:00.000Z"),
      },
      {
        identity,
        epoch,
        tick: 21,
        index: 2,
        score: "900",
        shift: 3,
        observedAt: new Date("2026-12-12T10:00:00.000Z"),
        updatedAt: new Date("2026-12-12T10:00:00.000Z"),
      },
      {
        identity,
        epoch,
        tick: 22,
        index: 3,
        score: "100",
        shift: 3,
        observedAt: new Date("2026-12-12T10:00:00.000Z"),
        updatedAt: new Date("2026-12-12T10:00:00.000Z"),
      },
    ]);

    // Highest shift first, then the lowest error at that shift.
    await expect(readBestParentRecord(db, identity, epoch)).resolves.toEqual({
      shift: 3,
      error: 100n,
      tick: 22,
      index: 3,
    });
    const gate = await readRecordGate(db, identity, epoch);
    expect(gate.tuple).toEqual({ shift: 3, error: 100n, tick: 22, index: 3 });

    // A durable record always wins over the observed parent tree.
    await applyOnchainRecord(db, {
      identity,
      epoch,
      shift: 1,
      error: 50n,
      tick: 30,
      index: 1,
      committedAt: new Date("2026-12-12T10:05:00.000Z"),
    });
    await expect(readRecordGate(db, identity, epoch)).resolves.toMatchObject({
      tuple: { shift: 1, error: 50n, tick: 30, index: 1 },
      source: IDENTITY_RECORD_SOURCE_ONCHAIN,
    });
  });

  it("requires a strictly better shift or error", async () => {
    expect(beatsRecord({ shift: 2, error: 100n }, { shift: 1, error: 900n })).toBe(true);
    expect(beatsRecord({ shift: 1, error: 99n }, { shift: 1, error: 100n })).toBe(true);
    expect(beatsRecord({ shift: 1, error: 100n }, { shift: 1, error: 100n })).toBe(false);
    expect(beatsRecord({ shift: 1, error: 101n }, { shift: 1, error: 100n })).toBe(false);
    expect(beatsRecord({ shift: 0, error: 1n }, { shift: 1, error: 900n })).toBe(false);
  });

  it("keeps records isolated by identity and epoch", async () => {
    const identity = newIdentity();
    await applyOnchainRecord(db, {
      identity,
      epoch,
      shift: 0,
      error: 4_000n,
      tick: 40,
      index: 0,
      committedAt: new Date("2026-12-12T10:00:00.000Z"),
    });
    await applyOnchainRecord(db, {
      identity,
      epoch: epoch + 1,
      shift: 0,
      error: 3_000n,
      tick: 41,
      index: 0,
      committedAt: new Date("2026-12-12T10:00:00.000Z"),
    });

    await expect(readIdentityRecord(db, identity, epoch)).resolves.toMatchObject({
      error: 4_000n,
      tick: 40,
    });
    await expect(readIdentityRecord(db, identity, epoch + 1)).resolves.toMatchObject({
      error: 3_000n,
      tick: 41,
    });
  });
});
