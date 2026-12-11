import { ANN_BYTES, MAX_UINT64, ULID_PATTERN } from "../protocol/constants.ts";
import { shareWeightV2, type WeightInput } from "../ledger/weighting.ts";
import { encodeMessagePack } from "../protocol/framing.ts";
import type { JobPayload } from "../protocol/messages.ts";
import { sha256Hex } from "./hash.ts";
import type { MiningJob, MiningWalk } from "./types.ts";

/** Root parent sentinel: `(tick=0, index=0xFFFFFFFF)` is the only root ref. */
export const ROOT_PARENT_TICK = 0;
export const ROOT_PARENT_INDEX = 4_294_967_295;
/** bpp9000 shift cap (`ADVANCE_THRESHOLD` frames stop at the anchor limit). */
export const MAX_SHIFT = 168;
/** First-frame target width; an error count is in `[0, FRAME_WIDTH]`. */
export const FRAME_WIDTH = 8_760n;

export interface Rating {
  score: bigint;
  shift: number;
}

export function isRootParent(parent: { tick: number; index: number }): boolean {
  return parent.tick === ROOT_PARENT_TICK && parent.index === ROOT_PARENT_INDEX;
}

/** Core `Rating::clearsFloor`: any advanced frame clears the frame-0 floor. */
export function clearsRatingFloor(rating: Rating, threshold: bigint): boolean {
  return rating.shift > 0 || rating.score <= threshold;
}

/** Core `Rating::isBetterThan`: higher shift wins; then lower error wins. */
export function ratingBeatsParent(child: Rating, parent: Rating): boolean {
  if (child.shift !== parent.shift) return child.shift > parent.shift;
  return child.score < parent.score;
}

/**
 * Deterministic PPLNS weight. The raw error count is lower-is-better, so it is
 * inverted before it is used as credit; shift scales the weight. Always > 0.
 */
export function shareCreditWeight(
  score: bigint,
  shift: number,
  factors: Omit<Partial<WeightInput>, "score" | "shift"> = {},
): bigint {
  return shareWeightV2({
    score,
    shift,
    poolThreshold: factors.poolThreshold ?? FRAME_WIDTH,
    parentScore: factors.parentScore,
    parentShift: factors.parentShift,
    parentDepth: factors.parentDepth,
  }).weight;
}

export type ShareRatingRejection =
  | "SHIFT_UNAVAILABLE"
  | "SHIFT_ABOVE_LIMIT"
  | "SCORE_ABOVE_THRESHOLD"
  | "PARENT_RATING_UNAVAILABLE"
  | "PARENT_NOT_BEATEN";

export interface ShareRatingInput {
  score: bigint;
  shift: number | undefined;
  shiftLimit: number | undefined;
  threshold: bigint;
  parent: { score: bigint; shift: number } | undefined;
  parentIsRoot: boolean;
  /** Parent shift recorded on the job; a scorer rating must agree with it. */
  jobParentShift: number;
}

/**
 * Local depth gate. Consensus acceptance is: the child clears the frame-0
 * floor, its shift does not exceed the anchor's shift limit, and a non-root
 * child strictly beats its parent re-rated on the child's task data. The
 * recorded parent score is never sufficient, and missing inputs fail closed.
 */
export function evaluateShareRating(
  input: ShareRatingInput,
): { ok: true } | { ok: false; reason: ShareRatingRejection } {
  const { shift, shiftLimit } = input;
  if (shift === undefined || !Number.isInteger(shift) || shift < 0) {
    return { ok: false, reason: "SHIFT_UNAVAILABLE" };
  }
  if (shiftLimit === undefined || !Number.isInteger(shiftLimit) || shiftLimit < 0) {
    return { ok: false, reason: "SHIFT_UNAVAILABLE" };
  }
  // Error precedence (spec/05-errors.md §8, depth gate) checks the frame-0
  // floor before the shift limit.
  if (!clearsRatingFloor({ score: input.score, shift }, input.threshold)) {
    return { ok: false, reason: "SCORE_ABOVE_THRESHOLD" };
  }
  if (shift > MAX_SHIFT || shift > shiftLimit) {
    return { ok: false, reason: "SHIFT_ABOVE_LIMIT" };
  }
  if (input.parentIsRoot) return { ok: true };

  const parent = input.parent;
  if (parent === undefined || !Number.isInteger(parent.shift) || parent.shift < 0) {
    return { ok: false, reason: "PARENT_RATING_UNAVAILABLE" };
  }
  if (parent.shift !== input.jobParentShift) {
    // The scorer must rate the exact parent carried by the job. A disagreement
    // is a scorer/job binding failure, not a share outcome.
    return { ok: false, reason: "PARENT_RATING_UNAVAILABLE" };
  }
  if (!ratingBeatsParent({ score: input.score, shift }, parent)) {
    return { ok: false, reason: "PARENT_NOT_BEATEN" };
  }
  return { ok: true };
}

/**
 * Canonical payload hash used to detect a conflicting re-issue of a jobId.
 * `walk` is a rig sampling hint and durable rows do not carry it, so hashing it
 * would make a restart look like a conflicting re-issue of the same job.
 */
export function jobPayloadHash(job: MiningJob): string {
  return sha256Hex(encodeMessagePack(jobPayloadBase(job)));
}

/** The durable identity of a job: everything acceptance and recovery depend on. */
function jobPayloadBase(job: MiningJob): Omit<JobPayload, "walk"> {
  return {
    jobId: job.jobId,
    epoch: job.epoch,
    issuedAt: job.issuedAt,
    deadline: job.deadline,
    anchor: { tick: job.anchor.tick, digest: job.anchor.digest },
    seed: job.seed,
    parent: {
      tick: job.parent.tick,
      index: job.parent.index,
      score: job.parent.score.toString(),
      shift: job.parent.shift,
      ann: job.parent.ann,
    },
    task: {
      topologyHash: job.task.topologyHash,
      dataHash: job.task.dataHash,
      artifactUrl: job.task.artifactUrl,
      artifactSha256: job.task.artifactSha256,
      sizeBytes: job.task.sizeBytes,
    },
    thresholds: {
      pool: job.thresholds.pool.toString(),
      network: job.thresholds.network.toString(),
    },
    nonce: { min: job.nonce.min.toString(), max: job.nonce.max.toString() },
    algorithm: { id: job.algorithm.id, version: job.algorithm.version },
  };
}

export function miningJobToPayload(job: MiningJob): JobPayload {
  const payload = jobPayloadBase(job);
  if (job.walk === undefined) return payload;
  return {
    ...payload,
    walk: {
      arms: job.walk.arms.map(([l, k, weight]) => [l, k, weight] as [number, number, number]),
      salt: job.walk.salt.toString(),
      ...(job.walk.cut === undefined
        ? {}
        : { cut: [...job.walk.cut], cutSteps: job.walk.cutSteps as number }),
    },
  };
}

export function miningJobFromPayload(payload: JobPayload): MiningJob {
  return {
    jobId: payload.jobId,
    epoch: payload.epoch,
    issuedAt: payload.issuedAt,
    deadline: payload.deadline,
    anchor: { tick: payload.anchor.tick, digest: payload.anchor.digest },
    seed: payload.seed,
    parent: {
      tick: payload.parent.tick,
      index: payload.parent.index,
      score: BigInt(payload.parent.score),
      // Legacy jobs predate the field; a missing shift is the root's 0.
      shift: payload.parent.shift ?? 0,
      ann: payload.parent.ann,
    },
    task: {
      topologyHash: payload.task.topologyHash,
      dataHash: payload.task.dataHash,
      artifactUrl: payload.task.artifactUrl,
      artifactSha256: payload.task.artifactSha256,
      sizeBytes: payload.task.sizeBytes,
    },
    thresholds: {
      pool: BigInt(payload.thresholds.pool),
      network: BigInt(payload.thresholds.network),
    },
    nonce: { min: BigInt(payload.nonce.min), max: BigInt(payload.nonce.max) },
    algorithm: { id: payload.algorithm.id, version: payload.algorithm.version },
    ...(payload.walk === undefined
      ? {}
      : {
          walk: {
            arms: payload.walk.arms.map(
              ([l, k, weight]) => [l, k, weight] as [number, number, number],
            ),
            salt: BigInt(payload.walk.salt),
            ...(payload.walk.cut === undefined
              ? {}
              : { cut: payload.walk.cut, cutSteps: payload.walk.cutSteps as number }),
          },
        }),
  };
}

/**
 * Rejects a job that cannot be served faithfully. ANN bytes are opaque and are
 * passed through unchanged; only their length is asserted.
 */
export function assertServableJob(job: MiningJob): void {
  if (!ULID_PATTERN.test(job.jobId)) {
    throw new Error("job id must be a canonical ULID");
  }
  if (!Number.isSafeInteger(job.epoch) || job.epoch < 0) {
    throw new Error(`job ${job.jobId} epoch must be a non-negative integer`);
  }
  if (!Number.isSafeInteger(job.issuedAt) || !Number.isSafeInteger(job.deadline)) {
    throw new Error(`job ${job.jobId} timestamps must be integer milliseconds`);
  }
  if (!Number.isSafeInteger(job.anchor.tick) || job.anchor.tick < 0) {
    throw new Error(`job ${job.jobId} anchor tick must be a non-negative integer`);
  }
  if (job.parent.ann.byteLength !== ANN_BYTES) {
    throw new Error(`job ${job.jobId} parent ANN must be ${ANN_BYTES} bytes`);
  }
  if (job.anchor.digest.byteLength !== 32 || job.seed.byteLength !== 32) {
    throw new Error(`job ${job.jobId} has a malformed 32-byte digest or identity public key`);
  }
  if (job.task.topologyHash.byteLength !== 32 || job.task.dataHash.byteLength !== 32) {
    throw new Error(`job ${job.jobId} has a malformed task hash`);
  }
  if (job.task.artifactSha256.byteLength !== 32) {
    throw new Error(`job ${job.jobId} has a malformed artifact hash`);
  }
  if (!Number.isSafeInteger(job.task.sizeBytes) || job.task.sizeBytes <= 0) {
    throw new Error(`job ${job.jobId} artifact size must be a positive integer`);
  }
  if (job.task.artifactUrl.length > 2_048 || !/^https:\/\/[^\s]+$/.test(job.task.artifactUrl)) {
    throw new Error(`job ${job.jobId} artifact URL must be HTTPS`);
  }
  if (job.deadline <= job.issuedAt) {
    throw new Error(`job ${job.jobId} deadline must be after issuedAt`);
  }
  if (job.nonce.min < 0n || job.nonce.max < 0n || job.nonce.min > job.nonce.max) {
    throw new Error(`job ${job.jobId} has a malformed nonce range`);
  }
  if (job.nonce.max > MAX_UINT64) {
    throw new Error(`job ${job.jobId} nonce range exceeds uint64`);
  }
  if (job.thresholds.pool <= 0n || job.thresholds.network <= 0n) {
    throw new Error(`job ${job.jobId} thresholds must be positive`);
  }
  if (!Number.isSafeInteger(job.parent.tick) || job.parent.tick < 0) {
    throw new Error(`job ${job.jobId} parent tick must be a non-negative integer`);
  }
  if (
    !Number.isSafeInteger(job.parent.index) ||
    job.parent.index < 0 ||
    job.parent.index > ROOT_PARENT_INDEX
  ) {
    throw new Error(`job ${job.jobId} parent index must be a uint32`);
  }
  if (job.parent.score < 0n) {
    throw new Error(`job ${job.jobId} parent score must be non-negative`);
  }
  if (!Number.isInteger(job.parent.shift) || job.parent.shift < 0 || job.parent.shift > MAX_SHIFT) {
    throw new Error(`job ${job.jobId} parent shift must be in 0..${MAX_SHIFT}`);
  }
  if (job.parent.tick === ROOT_PARENT_TICK) {
    if (job.parent.index !== ROOT_PARENT_INDEX) {
      throw new Error(`job ${job.jobId} uses a non-root tick-0 parent reference`);
    }
    if (job.parent.shift !== 0) {
      throw new Error(`job ${job.jobId} root parent shift must be 0`);
    }
  }
  if (job.walk !== undefined) assertServableWalk(job.jobId, job.walk);
}

/** Walk parameters a rig can sample; mirrors the GPP `job.walk` schema. */
function assertServableWalk(jobId: string, walk: MiningWalk): void {
  if (!Array.isArray(walk.arms) || walk.arms.length === 0 || walk.arms.length > 32) {
    throw new Error(`job ${jobId} walk arms must be a non-empty array of at most 32 arms`);
  }
  for (const arm of walk.arms) {
    if (!Array.isArray(arm) || arm.length !== 3) {
      throw new Error(`job ${jobId} walk arm must be [L, K, weight]`);
    }
    const [l, k, weight] = arm;
    if (!Number.isInteger(l) || l < 1 || l > 10) {
      throw new Error(`job ${jobId} walk arm L must be in 1..10`);
    }
    if (!Number.isInteger(k) || k < 0 || k > 255) {
      throw new Error(`job ${jobId} walk arm K must be in 0..255`);
    }
    if (!Number.isInteger(weight) || weight < 1 || weight > 2 ** 31 - 1) {
      throw new Error(`job ${jobId} walk arm weight must be a positive integer`);
    }
  }
  if (typeof walk.salt !== "bigint" || walk.salt < 0n || walk.salt > MAX_UINT64) {
    throw new Error(`job ${jobId} walk salt must be a uint64`);
  }
  if ((walk.cut === undefined) !== (walk.cutSteps === undefined)) {
    throw new Error(`job ${jobId} walk cut and cutSteps must be provided together`);
  }
  if (walk.cut !== undefined && walk.cutSteps !== undefined) {
    if (!Array.isArray(walk.cut) || walk.cut.length === 0) {
      throw new Error(`job ${jobId} walk cut must be a non-empty slot list`);
    }
    if (!Number.isInteger(walk.cutSteps) || walk.cutSteps < 1 || walk.cutSteps > 1_000) {
      throw new Error(`job ${jobId} walk cutSteps must be in 1..1000`);
    }
    const seen = new Set<number>();
    for (const slot of walk.cut) {
      if (!Number.isInteger(slot) || slot < 0 || slot > 3_071 || seen.has(slot)) {
        throw new Error(`job ${jobId} walk cut slots must be unique values in 0..3071`);
      }
      seen.add(slot);
    }
  }
}
