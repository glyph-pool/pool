import { z } from "zod";
import {
  ANN_BYTES,
  CAPABILITY_PATTERN,
  CLIENT_NAME_PATTERN,
  CLIENT_VERSION_PATTERN,
  CLOSE_CODE_SET,
  DECIMAL_FRACTION_PATTERN,
  DECIMAL_PATTERN,
  ERROR_CODE_PATTERN,
  MAX_CAPABILITIES,
  MAX_UINT64,
  SEMVER_PATTERN,
  STABLE_SEMVER_PATTERN,
  UINT64_DECIMAL_PATTERN,
  ULID_PATTERN,
  UUID_V7_PATTERN,
} from "./constants.ts";
import { GppError } from "./errors.ts";

const binary = z.custom<Uint8Array<ArrayBufferLike>>((value) => value instanceof Uint8Array);
const fixedBytes = (length: number) =>
  binary.refine((value) => value.byteLength === length, `must be exactly ${length} bytes`);

const timestamp = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const ulid = z.string().regex(ULID_PATTERN, "must be a canonical ULID");
const uuidV7 = z.string().regex(UUID_V7_PATTERN, "must be a canonical UUIDv7");
const decimal = z.string().regex(DECIMAL_PATTERN, "must be a decimal integer string");
const decimalFraction = z
  .string()
  .regex(DECIMAL_FRACTION_PATTERN, "must be a decimal-fraction string");
const uint64Decimal = z
  .string()
  .regex(UINT64_DECIMAL_PATTERN, "must be a uint64 decimal string")
  .refine((value) => BigInt(value) <= MAX_UINT64, "must fit uint64");
const stableSemver = z.string().max(32).regex(STABLE_SEMVER_PATTERN, "must be a stable semver");
const capability = z.string().max(64).regex(CAPABILITY_PATTERN, "must be a gpp/ capability id");
const capabilityList = z.array(capability).max(MAX_CAPABILITIES);
const errorCode = z.string().regex(ERROR_CODE_PATTERN, "must be a stable error code");

const anchorSchema = z.object({
  tick: timestamp,
  digest: fixedBytes(32),
});

const parentSchema = z.object({
  tick: timestamp,
  index: z.number().int().min(0).max(4_294_967_295),
  score: decimal,
  /**
   * Parent's achieved shift. Absent on legacy/root jobs, where it means 0; new
   * jobs always set it.
   */
  shift: z.number().int().min(0).max(168).optional(),
  ann: fixedBytes(ANN_BYTES),
});

const taskSchema = z.object({
  topologyHash: fixedBytes(32),
  dataHash: fixedBytes(32),
  artifactUrl: z
    .string()
    .max(2_048)
    .regex(/^https:\/\/[^\s]+$/, "must be an HTTPS URL"),
  artifactSha256: fixedBytes(32),
  sizeBytes: z.number().int().positive(),
});

const thresholdsSchema = z.object({
  pool: z.string().regex(DECIMAL_PATTERN),
  network: z.string().regex(DECIMAL_PATTERN),
});

const nonceRangeSchema = z
  .object({ min: uint64Decimal, max: uint64Decimal })
  .refine((value) => BigInt(value.min) <= BigInt(value.max), "nonce.min must be <= nonce.max");

const algorithmSchema = z.object({
  id: z.literal("bpp9000"),
  version: z.string().max(32).regex(CLIENT_VERSION_PATTERN),
});

export const helloPayloadSchema = z.object({
  protocolVersion: z.string().max(32).regex(SEMVER_PATTERN, "must be a semver"),
  client: z.object({
    name: z.string().regex(CLIENT_NAME_PATTERN),
    version: z.string().regex(CLIENT_VERSION_PATTERN),
    platform: z.enum(["linux", "macos", "windows", "other"]),
    arch: z.enum(["x86_64", "aarch64", "other"]).optional(),
  }),
  capabilities: capabilityList,
  auth: z
    .object({
      /** GPP/1 fixture spelling; the live pool authenticates rig tokens. */
      bearer: z.string().min(1).max(4_096).optional(),
      /** Live rig credential created by the user. */
      rigToken: z.string().min(1).max(4_096).optional(),
    })
    .refine(
      (value) => value.bearer !== undefined || value.rigToken !== undefined,
      "auth must carry a rig token",
    ),
  /** Miner-chosen accounting mode for this rig; absent means keep the current mode. */
  accountingMode: z.enum(["solo", "pplns"]).optional(),
  lane: z.number().int().min(0).max(31).optional(),
  resume: z.object({ token: z.string().min(1).max(512) }).optional(),
});

export const welcomePayloadSchema = z.object({
  sessionId: ulid,
  protocolVersion: stableSemver,
  capabilities: capabilityList,
  serverTime: timestamp,
  heartbeat: z
    .object({
      intervalMs: z.number().int().min(5_000).max(60_000),
      timeoutMs: z.number().int().min(10_000).max(180_000),
    })
    .refine(
      (value) => value.timeoutMs >= value.intervalMs * 2,
      "heartbeat.timeoutMs must be at least 2 x intervalMs",
    ),
  resumeToken: z.string().min(1).max(512).optional(),
  resumed: z.boolean(),
  limits: z.object({
    maxFrameBytes: z.literal(262_144),
    maxInflightShares: z.number().int().min(1).max(64),
    shareDeadlineGraceMs: z.number().int().min(0).max(30_000),
  }),
  /** Additive identification of the authenticated rig; absent in baseline fixtures. */
  rigId: z.string().min(1).max(128).optional(),
  userId: z.string().min(1).max(128).optional(),
});

export const epochPayloadSchema = z
  .object({
    epoch: z.number().int().min(0),
    phase: z.enum(["open", "mining", "closing", "closed"]),
    startsAt: timestamp,
    endsAt: timestamp,
  })
  .refine((value) => value.endsAt > value.startsAt, "epoch.endsAt must be after startsAt");

const walkArmSchema = z.tuple([
  z.number().int().min(1).max(10),
  z.number().int().min(0).max(255),
  z
    .number()
    .int()
    .min(1)
    .max(2 ** 31 - 1),
]);

const walkSchema = z
  .object({
    arms: z.array(walkArmSchema).min(1).max(32),
    /** uint64 decimal string, like `nonce`; 62-bit salts exceed JS safe integers. */
    salt: uint64Decimal,
    cut: z
      .array(z.number().int().min(0).max(3_071))
      .min(1)
      .max(3_072)
      .refine((slots) => new Set(slots).size === slots.length, "cut slots must be unique")
      .optional(),
    cutSteps: z.number().int().min(1).max(1_000).optional(),
  })
  .refine(
    (walk) => (walk.cut === undefined) === (walk.cutSteps === undefined),
    "cut and cutSteps must be provided together",
  );

export const jobPayloadSchema = z
  .object({
    jobId: ulid,
    epoch: z.number().int().min(0),
    issuedAt: timestamp,
    deadline: timestamp,
    anchor: anchorSchema,
    seed: fixedBytes(32),
    parent: parentSchema,
    task: taskSchema,
    thresholds: thresholdsSchema,
    nonce: nonceRangeSchema,
    algorithm: algorithmSchema,
    /** Optional rig sampling hint; absent on legacy/provider-only jobs. */
    walk: walkSchema.optional(),
  })
  .refine((value) => value.deadline > value.issuedAt, "job.deadline must be after issuedAt");

export const jobCancelPayloadSchema = z.object({
  jobId: ulid,
  reason: z.enum(["replaced", "expired", "epoch_closed", "draining"]),
  replacementJobId: ulid.optional(),
});

export const difficultyPayloadSchema = z.object({
  pool: z.string().regex(DECIMAL_PATTERN),
  network: z.string().regex(DECIMAL_PATTERN),
  effectiveFrom: timestamp,
});

const hwPercent = z
  .string()
  .regex(DECIMAL_FRACTION_PATTERN, "must be a decimal fraction string")
  .transform(Number)
  .refine((value) => value >= 0 && value <= 100, "must be between 0 and 100");

const hwTemperature = z
  .string()
  .regex(DECIMAL_FRACTION_PATTERN, "must be a decimal fraction string")
  .transform(Number)
  .refine((value) => value >= 0 && value <= 200, "must be between 0 and 200");

const hwWatts = z
  .string()
  .regex(DECIMAL_FRACTION_PATTERN, "must be a decimal fraction string")
  .transform(Number)
  .refine((value) => value >= 0, "must be non-negative");

const hwInteger = z.number().int().min(0).max(4_294_967_295);

/**
 * One hardware device on a `hashrate` payload. Fractional metrics arrive as
 * decimal-fraction strings (GPP/1 has no floats) and are normalized to numbers
 * for the telemetry row and API.
 */
export const hashrateDeviceSchema = z.object({
  id: z.string().min(1).max(64),
  hashesPerSecond: decimalFraction,
  kind: z.enum(["cpu", "gpu"]).optional(),
  model: z.string().min(1).max(128).optional(),
  utilizationPercent: hwPercent.optional(),
  temperatureC: hwTemperature.optional(),
  powerW: hwWatts.optional(),
  fanPercent: hwPercent.optional(),
  fanRpm: hwInteger.optional(),
  coreClockMhz: hwInteger.optional(),
  memoryClockMhz: hwInteger.optional(),
  memoryUsedMb: hwInteger.optional(),
  memoryTotalMb: hwInteger.optional(),
  threads: hwInteger.optional(),
});

/**
 * Normalized miner diagnostics as stored in `rig_telemetry.details` and
 * returned by `/v1/rigs`. Fractional metrics are already numbers here.
 */
export const minerDetailsPayloadSchema = z.object({
  algorithm: z.string().min(1).max(128).optional(),
  endpoint: z.string().min(1).max(256).optional(),
  uptimeSeconds: z.number().int().min(0).optional(),
  attempts: z.number().int().min(0).optional(),
  candidates: z.number().int().min(0).optional(),
  bestScore: decimal.optional(),
  shares: z
    .object({
      inflight: z.number().int().min(0).optional(),
      queued: z.number().int().min(0).optional(),
      stale: z.number().int().min(0).optional(),
      duplicates: z.number().int().min(0).optional(),
      providerPending: z.number().int().min(0).optional(),
    })
    .optional(),
  jobDeadline: timestamp.optional(),
  phase: z.enum(["open", "mining", "closing", "closed"]).optional(),
  poolThreshold: decimal.optional(),
  networkThreshold: decimal.optional(),
  rttMs: z.number().finite().min(0).optional(),
});

export type MinerDetailsPayload = z.infer<typeof minerDetailsPayloadSchema>;

/** Wire shape: GPP/1 has no floats, so `rttMs` arrives as a decimal-fraction string. */
const minerDetailsWireSchema = minerDetailsPayloadSchema.extend({
  rttMs: z
    .string()
    .regex(DECIMAL_FRACTION_PATTERN, "must be a decimal fraction string")
    .transform(Number)
    .refine((value) => Number.isFinite(value), "must be a finite number")
    .optional(),
});

/**
 * Diagnostics are advisory, so a malformed `details` object is dropped instead
 * of failing the whole hashrate report.
 */
function parseMinerDetails(value: unknown): MinerDetailsPayload | undefined {
  const parsed = minerDetailsWireSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const hashrateSchema = z.object({
  sampledAt: timestamp,
  windowMs: z.number().int().min(1_000).max(3_600_000),
  hashesPerSecond: decimalFraction,
  devices: z.array(hashrateDeviceSchema).max(16).optional(),
  backend: z.enum(["cpu", "gpu", "auto"]).optional(),
  threads: z.number().int().min(1).max(256).optional(),
  jobId: z.string().min(1).max(128).optional(),
  shares: z
    .object({
      submitted: z.number().int().min(0),
      accepted: z.number().int().min(0),
      rejected: z.number().int().min(0),
    })
    .optional(),
  state: z.enum(["running", "idle", "error"]).optional(),
  errorCode: z.string().min(1).max(64).optional(),
  errorMessage: z.string().min(1).max(256).optional(),
  details: z.unknown().transform(parseMinerDetails).optional(),
});

export const sharePayloadSchema = z.object({
  shareId: uuidV7,
  jobId: ulid,
  nonce: uint64Decimal,
  solution: binary.refine(
    (value) => value.byteLength === 32,
    "must be the full 32-byte Qubic nonce for bpp9000",
  ),
  hashrate: z.object({ hashesPerSecond: decimalFraction }).optional(),
  /** Miner-local rating; used only to admit record-eligible shares to scoring. */
  score: decimal.optional(),
  shift: z.number().int().min(0).max(168).optional(),
  /**
   * Parent re-rated by the miner on this job's task data. Advisory only: with
   * both fields and the claimed child rating, admission may reject a share
   * before scoring, but every admitted share is still re-scored.
   */
  parentError: decimal.optional(),
  parentShift: z.number().int().min(0).max(168).optional(),
});

export const hashratePayloadSchema = hashrateSchema;

export const verdictPayloadSchema = z
  .object({
    shareId: uuidV7,
    status: z.enum(["accepted", "rejected", "stale"]),
    stage: z.enum(["pool", "provider"]),
    final: z.boolean(),
    duplicate: z.boolean(),
    reasonCode: errorCode.optional(),
    score: decimal.optional(),
    shift: z.number().int().min(0).max(168).optional(),
    credit: decimal.optional(),
    provider: z
      .object({
        status: z.enum(["accepted", "rejected", "stale"]),
        reference: z.string().min(1).max(128).optional(),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    if (value.status !== "accepted" && value.reasonCode === undefined) {
      context.addIssue({ code: "custom", message: "reasonCode is required unless accepted" });
    }
    if (value.status === "accepted" && value.score === undefined) {
      context.addIssue({ code: "custom", message: "score is required when accepted" });
    }
    if (value.stage === "provider" && value.status === "accepted" && value.credit === undefined) {
      context.addIssue({
        code: "custom",
        message: "credit is required for provider-stage accepted verdicts",
      });
    }
  });

export const creditPayloadSchema = z.object({
  epoch: z.number().int().min(0),
  acceptedShares: z.number().int().min(0),
  creditedScore: decimal,
  pendingScore: decimal,
  creditedShift: z.number().int().min(0).optional(),
  unit: z.literal("score"),
});

export const statsPayloadSchema = z.object({
  epoch: z.number().int().min(0),
  minersOnline: z.number().int().min(0),
  poolHashrate: decimalFraction,
  sharesAccepted: z.number().int().min(0),
  sharesRejected: z.number().int().min(0),
  updatedAt: timestamp,
});

export const pingPayloadSchema = z.object({ nonce: z.number().int().min(0) });

export const pongPayloadSchema = z.object({
  nonce: z.number().int().min(0),
  serverTime: timestamp.optional(),
});

export const errorPayloadSchema = z.object({
  code: errorCode,
  message: z.string().min(1).max(512),
  retryable: z.boolean(),
  ref: ulid.optional(),
  retryAfterMs: z.number().int().min(1).max(3_600_000).optional(),
  details: z
    .record(z.string().max(64), z.union([z.string().max(256), z.number(), z.boolean()]))
    .refine((value) => Object.keys(value).length <= 16, "details may have at most 16 keys")
    .optional(),
});

export const closePayloadSchema = z.object({
  code: z
    .number()
    .int()
    .refine((code) => CLOSE_CODE_SET[code] === true, "unknown close code"),
  reason: z.string().min(1).max(256),
  retryable: z.boolean(),
  reconnectAfterMs: z.number().int().min(0).max(3_600_000).optional(),
});

export const payloadSchemas = {
  hello: helloPayloadSchema,
  welcome: welcomePayloadSchema,
  epoch: epochPayloadSchema,
  job: jobPayloadSchema,
  job_cancel: jobCancelPayloadSchema,
  difficulty: difficultyPayloadSchema,
  share: sharePayloadSchema,
  verdict: verdictPayloadSchema,
  hashrate: hashratePayloadSchema,
  credit: creditPayloadSchema,
  stats: statsPayloadSchema,
  ping: pingPayloadSchema,
  pong: pongPayloadSchema,
  error: errorPayloadSchema,
  close: closePayloadSchema,
} as const;

export type HelloPayload = z.infer<typeof helloPayloadSchema>;
export type WelcomePayload = z.infer<typeof welcomePayloadSchema>;
export type EpochPayload = z.infer<typeof epochPayloadSchema>;
export type JobPayload = z.infer<typeof jobPayloadSchema>;
export type JobCancelPayload = z.infer<typeof jobCancelPayloadSchema>;
export type DifficultyPayload = z.infer<typeof difficultyPayloadSchema>;
export type SharePayload = z.infer<typeof sharePayloadSchema>;
export type VerdictPayload = z.infer<typeof verdictPayloadSchema>;
export type HashrateDevice = z.infer<typeof hashrateDeviceSchema>;
export type HashratePayload = z.infer<typeof hashratePayloadSchema>;
export type CreditPayload = z.infer<typeof creditPayloadSchema>;
export type StatsPayload = z.infer<typeof statsPayloadSchema>;
export type PingPayload = z.infer<typeof pingPayloadSchema>;
export type PongPayload = z.infer<typeof pongPayloadSchema>;
export type ErrorPayload = z.infer<typeof errorPayloadSchema>;
export type ClosePayload = z.infer<typeof closePayloadSchema>;

export interface PayloadByType {
  hello: HelloPayload;
  welcome: WelcomePayload;
  epoch: EpochPayload;
  job: JobPayload;
  job_cancel: JobCancelPayload;
  difficulty: DifficultyPayload;
  share: SharePayload;
  verdict: VerdictPayload;
  hashrate: HashratePayload;
  credit: CreditPayload;
  stats: StatsPayload;
  ping: PingPayload;
  pong: PongPayload;
  error: ErrorPayload;
  close: ClosePayload;
}

export class PayloadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadValidationError";
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 4)
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "payload";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/**
 * Validates a decoded payload. Unknown fields are ignored (the schema strips
 * them), matching spec/03-messages.md §18; known fields and bounds are strict.
 */
export function parsePayload<T extends keyof PayloadByType>(
  type: T,
  payload: unknown,
): PayloadByType[T] {
  if (type === "hello") {
    const auth =
      payload !== null && typeof payload === "object" && "auth" in payload ? payload.auth : null;
    const bearer =
      auth !== null && typeof auth === "object" && "bearer" in auth ? auth.bearer : null;
    const rigToken =
      auth !== null && typeof auth === "object" && "rigToken" in auth ? auth.rigToken : null;
    const hasBearer = typeof bearer === "string" && bearer.length > 0;
    const hasRigToken = typeof rigToken === "string" && rigToken.length > 0;
    if (!hasBearer && !hasRigToken) {
      throw new GppError("AUTH_REQUIRED", "hello.auth must carry a rig token", {
        closeCode: false,
      });
    }
  }

  const result = payloadSchemas[type].safeParse(payload);
  if (!result.success) {
    throw new PayloadValidationError(formatIssues(result.error));
  }
  return result.data as PayloadByType[T];
}
