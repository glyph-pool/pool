import type { RigIdentity } from "../rigs/index.ts";

export type EpochPhase = "open" | "mining" | "closing" | "closed";

export interface EpochState {
  epoch: number;
  phase: EpochPhase;
  startsAt: number;
  endsAt: number;
}

export interface MiningJob {
  jobId: string;
  epoch: number;
  issuedAt: number;
  deadline: number;
  anchor: { tick: number; digest: Uint8Array };
  /** bpp9000 ant computor identity public key (32 bytes), not a random seed. */
  seed: Uint8Array;
  parent: { tick: number; index: number; score: bigint; ann: Uint8Array };
  task: {
    topologyHash: Uint8Array;
    dataHash: Uint8Array;
    artifactUrl: string;
    artifactSha256: Uint8Array;
    sizeBytes: number;
  };
  thresholds: { pool: bigint; network: bigint };
  nonce: { min: bigint; max: bigint };
  algorithm: { id: "bpp9000"; version: string };
}

export interface MiningDifficulty {
  pool: bigint;
  network: bigint;
  effectiveFrom: number;
}

/** Provider-projected state for one rig. Nothing here may be invented locally. */
export interface JobSnapshot {
  epoch: EpochState | null;
  job: MiningJob | null;
  difficulty: MiningDifficulty | null;
  /**
   * 32-byte epoch mining seed (provider `spectrumDigest`) decoded from the
   * verified `glyph-task-v1` artifact. Not a wire field; the scorer needs it
   * alongside `job.seed` (identity public key).
   */
  epochMiningSeed?: Uint8Array;
}

/**
 * Injected provider/job-manager boundary. The provider slice will supply a
 * durable, cached implementation; until then the default source has no work.
 */
export interface JobSource {
  snapshotFor(identity: RigIdentity): Promise<JobSnapshot>;
}

export class JobSourceUnavailableError extends Error {
  constructor(message = "job source unavailable") {
    super(message);
    this.name = "JobSourceUnavailableError";
  }
}

export interface ShareScore {
  /**
   * Pool re-score: an unsigned bpp9000 error count where lower is better.
   * A share is eligible when `score <= job.thresholds.pool`; ranking is
   * ascending by score.
   */
  score: bigint;
  shift?: number;
  ranking?: Uint8Array;
}

export interface ShareScoringInput {
  job: MiningJob;
  /** uint64 search-index hint; never the full Qubic nonce. */
  nonce: bigint;
  /** Full 32-byte Qubic nonce; the scorer's `nonce` input. */
  solution: Uint8Array;
  /** 32-byte epoch mining seed from the verified glyph-task-v1 artifact. */
  epochMiningSeed?: Uint8Array;
}

// The scorer receives `job.seed`, which is the 32-byte computor identity
// public key required by bpp9000 ant root and mutation scoring.

/**
 * Injected scorer boundary. The native FFI scorer will implement this; the
 * pool never invents a score when no scorer is wired.
 */
export interface ShareScorer {
  scoreShare(input: ShareScoringInput): Promise<ShareScore>;
}

export class ScorerUnavailableError extends Error {
  constructor(message = "scorer unavailable") {
    super(message);
    this.name = "ScorerUnavailableError";
  }
}

export class ShareInvalidError extends Error {
  constructor(message = "share is invalid") {
    super(message);
    this.name = "ShareInvalidError";
  }
}

/** No job source wired: the pool serves sessions but has no provider-backed work. */
export class EmptyJobSource implements JobSource {
  async snapshotFor(): Promise<JobSnapshot> {
    return { epoch: null, job: null, difficulty: null };
  }
}

/** No scorer wired: every share receives a retryable SCORER_UNAVAILABLE error. */
export class UnavailableShareScorer implements ShareScorer {
  async scoreShare(): Promise<ShareScore> {
    throw new ScorerUnavailableError();
  }
}

export type { RigIdentity };
