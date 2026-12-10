import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client.ts";
import { rigTelemetry } from "../jobs/schema.ts";
import { type AccountingMode, resolveRigModes } from "../ledger/service.ts";
import {
  type HashrateDevice,
  type MinerDetailsPayload,
  minerDetailsPayloadSchema,
} from "../protocol/messages.ts";
import { rigs } from "./schema.ts";
import { generateRigToken } from "./token.ts";

export interface RigSummary {
  id: string;
  name: string;
  tokenPrefix: string;
  createdAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  rotatedAt: Date | null;
}

export interface RigTelemetrySummary {
  epoch: number;
  sampledAt: Date;
  windowMs: number;
  hashesPerSecond: string;
  devices: HashrateDevice[];
  details: MinerDetailsPayload | null;
  backend: string | null;
  threads: number | null;
  jobId: string | null;
  shares: { submitted: number; accepted: number; rejected: number } | null;
  state: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

/** A rig listing row plus the effective mode for that rig. */
export interface RigListing extends RigSummary {
  mode: AccountingMode;
  telemetry: RigTelemetrySummary | null;
}

export type RigOperationResult =
  | { ok: true; rig: RigSummary }
  | { ok: false; reason: "not_found" | "revoked" };

export type RigRotationResult =
  | { ok: true; rig: RigSummary; token: string }
  | { ok: false; reason: "not_found" | "revoked" };

export interface IssuedRig {
  rig: RigSummary;
  /** Plaintext credential; the caller must return it exactly once. */
  token: string;
}

const summaryColumns = {
  id: rigs.id,
  name: rigs.name,
  tokenPrefix: rigs.tokenPrefix,
  createdAt: rigs.createdAt,
  lastSeenAt: rigs.lastSeenAt,
  revokedAt: rigs.revokedAt,
  rotatedAt: rigs.rotatedAt,
} as const;

async function rigExistsForUser(userId: string, rigId: string): Promise<boolean> {
  const rows = await db
    .select({ id: rigs.id })
    .from(rigs)
    .where(and(eq(rigs.id, rigId), eq(rigs.userId, userId)))
    .limit(1);
  return rows.length > 0;
}

/** Create a rig and its first credential. The plaintext is returned once. */
export async function createRig(userId: string, name: string): Promise<IssuedRig> {
  const credential = generateRigToken();
  const rows = await db
    .insert(rigs)
    .values({
      userId,
      name,
      tokenPrefix: credential.prefix,
      tokenHash: credential.hash,
    })
    .returning(summaryColumns);

  const rig = rows[0];
  if (!rig) {
    throw new Error("rig insert returned no row");
  }

  return { rig, token: credential.token };
}

/** List a user's rigs with effective modes, newest first. Hashes never leave the database. */
export async function listRigs(userId: string): Promise<RigListing[]> {
  const rows = await db
    .select(summaryColumns)
    .from(rigs)
    .where(eq(rigs.userId, userId))
    .orderBy(desc(rigs.createdAt), desc(rigs.id));

  const ids = rows.map((row) => row.id);
  const modes = await resolveRigModes(userId, ids);
  const telemetry = ids.length
    ? await db.select().from(rigTelemetry).where(inArray(rigTelemetry.rigId, ids))
    : [];
  const telemetryByRig = new Map(
    telemetry.map((row) => [
      row.rigId,
      {
        epoch: row.epoch,
        sampledAt: row.sampledAt,
        windowMs: row.windowMs,
        hashesPerSecond: row.hashesPerSecond,
        devices: parseDevices(row.devices),
        details: parseDetails(row.details),
        backend: row.backend,
        threads: row.threads,
        jobId: row.jobId,
        state: row.state,
        errorCode: row.errorCode,
        errorMessage: row.errorMessage,
        shares:
          row.sharesSubmitted === null && row.sharesAccepted === null && row.sharesRejected === null
            ? null
            : {
                submitted: row.sharesSubmitted ?? 0,
                accepted: row.sharesAccepted ?? 0,
                rejected: row.sharesRejected ?? 0,
              },
      } satisfies RigTelemetrySummary,
    ]),
  );
  return rows.map((row) => ({
    ...row,
    mode: modes.get(row.id) ?? "pplns",
    telemetry: telemetryByRig.get(row.id) ?? null,
  }));
}

function optionalNumber(value: unknown, maximum = Number.POSITIVE_INFINITY): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maximum
    ? value
    : undefined;
}

function optionalInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 4_294_967_295
    ? value
    : undefined;
}

function parseDevice(value: unknown): HashrateDevice | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.hashesPerSecond !== "string") return null;
  const device: HashrateDevice = {
    id: record.id,
    hashesPerSecond: record.hashesPerSecond,
  };
  if (record.kind === "cpu" || record.kind === "gpu") device.kind = record.kind;
  if (typeof record.model === "string" && record.model.length > 0) device.model = record.model;
  const utilizationPercent = optionalNumber(record.utilizationPercent, 100);
  if (utilizationPercent !== undefined) device.utilizationPercent = utilizationPercent;
  const temperatureC = optionalNumber(record.temperatureC, 200);
  if (temperatureC !== undefined) device.temperatureC = temperatureC;
  const powerW = optionalNumber(record.powerW);
  if (powerW !== undefined) device.powerW = powerW;
  const fanPercent = optionalNumber(record.fanPercent, 100);
  if (fanPercent !== undefined) device.fanPercent = fanPercent;
  const fanRpm = optionalInteger(record.fanRpm);
  if (fanRpm !== undefined) device.fanRpm = fanRpm;
  const coreClockMhz = optionalInteger(record.coreClockMhz);
  if (coreClockMhz !== undefined) device.coreClockMhz = coreClockMhz;
  const memoryClockMhz = optionalInteger(record.memoryClockMhz);
  if (memoryClockMhz !== undefined) device.memoryClockMhz = memoryClockMhz;
  const memoryUsedMb = optionalInteger(record.memoryUsedMb);
  if (memoryUsedMb !== undefined) device.memoryUsedMb = memoryUsedMb;
  const memoryTotalMb = optionalInteger(record.memoryTotalMb);
  if (memoryTotalMb !== undefined) device.memoryTotalMb = memoryTotalMb;
  const threads = optionalInteger(record.threads);
  if (threads !== undefined) device.threads = threads;
  return device;
}

export function parseDevices(raw: string): RigTelemetrySummary["devices"] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value) => {
      const device = parseDevice(value);
      return device === null ? [] : [device];
    });
  } catch {
    return [];
  }
}

/** Stored advisory diagnostics; malformed JSON or shape yields `null`. */
export function parseDetails(raw: string | null): MinerDetailsPayload | null {
  if (raw === null) return null;
  try {
    const parsed = minerDetailsPayloadSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Rename an active rig owned by `userId`. */
export async function renameRig(
  userId: string,
  rigId: string,
  name: string,
): Promise<RigOperationResult> {
  const updated = await db
    .update(rigs)
    .set({ name })
    .where(and(eq(rigs.id, rigId), eq(rigs.userId, userId), isNull(rigs.revokedAt)))
    .returning(summaryColumns);

  const rig = updated[0];
  if (rig) {
    return { ok: true, rig };
  }

  return {
    ok: false,
    reason: (await rigExistsForUser(userId, rigId)) ? "revoked" : "not_found",
  };
}

/** Revoke a rig. Idempotence is deliberately not silent: a second call is a conflict. */
export async function revokeRig(userId: string, rigId: string): Promise<RigOperationResult> {
  const revokedAt = new Date();
  const updated = await db
    .update(rigs)
    .set({ revokedAt })
    .where(and(eq(rigs.id, rigId), eq(rigs.userId, userId), isNull(rigs.revokedAt)))
    .returning(summaryColumns);

  const rig = updated[0];
  if (rig) {
    return { ok: true, rig };
  }

  return {
    ok: false,
    reason: (await rigExistsForUser(userId, rigId)) ? "revoked" : "not_found",
  };
}

/**
 * Replace an active rig's credential. The previous hash is overwritten in the
 * same row, so the old plaintext stops authenticating immediately.
 */
export async function rotateRigToken(userId: string, rigId: string): Promise<RigRotationResult> {
  const credential = generateRigToken();
  const updated = await db
    .update(rigs)
    .set({
      tokenPrefix: credential.prefix,
      tokenHash: credential.hash,
      rotatedAt: new Date(),
    })
    .where(and(eq(rigs.id, rigId), eq(rigs.userId, userId), isNull(rigs.revokedAt)))
    .returning(summaryColumns);

  const rig = updated[0];
  if (rig) {
    return { ok: true, rig, token: credential.token };
  }

  return {
    ok: false,
    reason: (await rigExistsForUser(userId, rigId)) ? "revoked" : "not_found",
  };
}
