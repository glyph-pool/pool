import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client.ts";
import { providerIdentityLeases, type RigTelemetryRow, rigTelemetry } from "../jobs/schema.ts";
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

/** One miner lane's latest assignment, with the identity leased to it. */
export interface RigTelemetryLane {
  lane: number;
  identity: string | null;
  jobId: string | null;
  state: string | null;
  hashesPerSecond: string;
  updatedAt: Date;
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
  /** Live lanes only, sorted by lane. Empty when no lane reported within 10 s. */
  lanes: RigTelemetryLane[];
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

const TELEMETRY_LIVE_MS = 10_000;
const TELEMETRY_DEVICE_MS = 300_000;

function aggregateShares(rows: readonly RigTelemetryRow[]): RigTelemetrySummary["shares"] {
  let submitted = 0;
  let accepted = 0;
  let rejected = 0;
  let present = false;
  for (const row of rows) {
    if (
      row.sharesSubmitted === null &&
      row.sharesAccepted === null &&
      row.sharesRejected === null
    ) {
      continue;
    }
    present = true;
    submitted += row.sharesSubmitted ?? 0;
    accepted += row.sharesAccepted ?? 0;
    rejected += row.sharesRejected ?? 0;
  }
  return present ? { submitted, accepted, rejected } : null;
}

/**
 * Collapse per-lane rows into the rig-level snapshot the API and dashboard
 * expect. Rates and share counters only include lanes seen in the last 10 s;
 * devices linger for five minutes so a rolling GPU update does not flicker.
 * A job id is reported only when every live lane agrees; otherwise the literal
 * `multiple` keeps the web parser's string contract intact.
 */
export function aggregateRigTelemetryRows(
  rows: readonly RigTelemetryRow[],
  at: number = Date.now(),
  identityByLane?: ReadonlyMap<string, string>,
): RigTelemetrySummary | null {
  if (rows.length === 0) return null;
  const candidates = rows.filter((row) => row.updatedAt.getTime() >= at - TELEMETRY_DEVICE_MS);
  if (candidates.length === 0) return null;
  const live = candidates.filter((row) => row.updatedAt.getTime() >= at - TELEMETRY_LIVE_MS);
  const latest = (live.length > 0 ? live : candidates).reduce((left, right) =>
    right.updatedAt > left.updatedAt ? right : left,
  );

  let hashes = 0;
  for (const row of live) {
    const value = Number(row.hashesPerSecond);
    if (Number.isFinite(value)) hashes += value;
  }
  const threads = live.reduce((maximum, row) => Math.max(maximum, row.threads ?? 0), 0);

  const devices = new Map<string, RigTelemetrySummary["devices"][number]>();
  for (const row of [...candidates].sort(
    (left, right) => left.updatedAt.getTime() - right.updatedAt.getTime(),
  )) {
    for (const device of parseDevices(row.devices)) devices.set(device.id, device);
  }

  const liveJobIds = live.map((row) => row.jobId);
  const firstJobId = liveJobIds[0] ?? null;
  const jobId =
    live.length === 0
      ? null
      : liveJobIds.every((value) => value === firstJobId)
        ? firstJobId
        : "multiple";
  const liveError = live.find((row) => row.errorCode !== null || row.errorMessage !== null);
  const latestError = candidates.find((row) => row.errorCode !== null || row.errorMessage !== null);
  const anyError = liveError !== undefined;
  const anyRunning = live.some((row) => row.state === "running");
  const lanes: RigTelemetryLane[] = [...live]
    .sort((left, right) => left.lane - right.lane)
    .map((row) => ({
      lane: row.lane,
      identity: identityByLane?.get(`${row.lane}:${row.epoch}`) ?? null,
      jobId: row.jobId,
      state: row.state,
      hashesPerSecond: row.hashesPerSecond,
      updatedAt: row.updatedAt,
    }));

  return {
    epoch: latest.epoch,
    // No live lane still leaves a device-retention snapshot; report zero rate
    // rather than a stale number the dashboard would label live.
    sampledAt: latest.sampledAt,
    windowMs: latest.windowMs,
    hashesPerSecond: (live.length === 0 ? 0 : hashes).toFixed(1),
    devices: [...devices.values()],
    details: parseDetails(latest.details),
    backend: latest.backend,
    threads: threads > 0 ? threads : null,
    jobId,
    shares: aggregateShares(live),
    state: anyError ? "error" : anyRunning ? "running" : latest.state,
    errorCode: (anyError ? liveError : latestError)?.errorCode ?? null,
    errorMessage: (anyError ? liveError : latestError)?.errorMessage ?? null,
    lanes,
  };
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
  const telemetry: RigTelemetryRow[] = [];
  const leases: { rigId: string; lane: number; epoch: number; identity: string }[] = [];
  if (ids.length > 0) {
    const [telemetryRows, leaseRows] = await Promise.all([
      db.select().from(rigTelemetry).where(inArray(rigTelemetry.rigId, ids)),
      db
        .select({
          rigId: providerIdentityLeases.rigId,
          lane: providerIdentityLeases.lane,
          epoch: providerIdentityLeases.epoch,
          identity: providerIdentityLeases.identity,
        })
        .from(providerIdentityLeases)
        .where(
          and(
            inArray(providerIdentityLeases.rigId, ids),
            gt(providerIdentityLeases.expiresAt, new Date()),
          ),
        )
        .orderBy(desc(providerIdentityLeases.leasedAt)),
    ]);
    telemetry.push(...telemetryRows);
    leases.push(...leaseRows);
  }
  const telemetryByRig = new Map<string, RigTelemetryRow[]>();
  for (const row of telemetry) {
    const list = telemetryByRig.get(row.rigId) ?? [];
    list.push(row);
    telemetryByRig.set(row.rigId, list);
  }
  // Leases are ordered newest first, so the first row per lane/epoch wins.
  const identityByRig = new Map<string, Map<string, string>>();
  for (const lease of leases) {
    const rigIdentities = identityByRig.get(lease.rigId) ?? new Map<string, string>();
    const key = `${lease.lane}:${lease.epoch}`;
    if (!rigIdentities.has(key)) rigIdentities.set(key, lease.identity);
    identityByRig.set(lease.rigId, rigIdentities);
  }
  const at = Date.now();
  return rows.map((row) => ({
    ...row,
    mode: modes.get(row.id) ?? "pplns",
    telemetry: aggregateRigTelemetryRows(
      telemetryByRig.get(row.id) ?? [],
      at,
      identityByRig.get(row.id),
    ),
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
