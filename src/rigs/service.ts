import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client.ts";
import { type AccountingMode, resolveRigModes } from "../ledger/service.ts";
import { rigTelemetry } from "../jobs/schema.ts";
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
  devices: { id: string; hashesPerSecond: string }[];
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

function parseDevices(raw: string): RigTelemetrySummary["devices"] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value) => {
      if (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { id?: unknown }).id === "string" &&
        typeof (value as { hashesPerSecond?: unknown }).hashesPerSecond === "string"
      ) {
        return [
          {
            id: (value as { id: string }).id,
            hashesPerSecond: (value as { hashesPerSecond: string }).hashesPerSecond,
          },
        ];
      }
      return [];
    });
  } catch {
    return [];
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
