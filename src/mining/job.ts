import { ANN_BYTES } from "../protocol/constants.ts";
import { encodeMessagePack } from "../protocol/framing.ts";
import type { JobPayload } from "../protocol/messages.ts";
import { sha256Hex } from "./hash.ts";
import type { MiningJob } from "./types.ts";

/** Canonical payload hash used to detect a conflicting re-issue of a jobId. */
export function jobPayloadHash(job: MiningJob): string {
  return sha256Hex(encodeMessagePack(miningJobToPayload(job)));
}

export function miningJobToPayload(job: MiningJob): JobPayload {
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
  };
}

/**
 * Rejects a job that cannot be served faithfully. ANN bytes are opaque and are
 * passed through unchanged; only their length is asserted.
 */
export function assertServableJob(job: MiningJob): void {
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
  if (job.deadline <= job.issuedAt) {
    throw new Error(`job ${job.jobId} deadline must be after issuedAt`);
  }
  if (job.nonce.min > job.nonce.max) {
    throw new Error(`job ${job.jobId} has an inverted nonce range`);
  }
  if (job.thresholds.pool <= 0n || job.thresholds.network <= 0n) {
    throw new Error(`job ${job.jobId} thresholds must be positive`);
  }
}
