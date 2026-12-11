import type { RigIdentity } from "../rigs/index.ts";

export type EpochPhase = "open" | "mining" | "closing" | "closed";

export interface EpochState {
  epoch: number;
  phase: EpochPhase;
  startsAt: number;
  endsAt: number;
}

/** One GPP/1 walk shape: `[L, K, weight]`, weight a positive relative integer. */
export type MiningWalkArm = readonly [l: number, k: number, weight: number];

/**
 * Optional `job.walk` rig hint for crafting and root-cut search. It changes how
 * a rig samples nonces, never what the pool accepts; legacy jobs omit it.
 */
export interface MiningWalk {
  arms: readonly MiningWalkArm[];
  /** uint64 per-job nonce salt; carried on the wire as a decimal string. */
  salt: bigint;
  /** Slots a root cut walk rewires in its first `cutSteps` steps. */
  cut?: readonly number[];
  cutSteps?: number;
}

export interface MiningJob {
  jobId: string;
  epoch: number;
  issuedAt: number;
  deadline: number;
  anchor: { tick: number; digest: Uint8Array };
  /** bpp9000 ant computor identity public key (32 bytes), not a random seed. */
  seed: Uint8Array;
  /**
   * Parent node. `score` is the parent's recorded error count and is advisory
   * only: acceptance compares the child against the parent re-rated on the
   * child's task data. `shift` is the parent's achieved shift (0 for the
   * virtual root and for legacy jobs that predate the field).
   */
  parent: { tick: number; index: number; score: bigint; shift: number; ann: Uint8Array };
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
  /** Engine-selected walk parameters; absent for provider-only jobs. */
  walk?: MiningWalk;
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
  /**
   * Provider task-data shift limit, verified against the anchor. Local
   * acceptance rejects any child whose shift exceeds it. `undefined` means the
   * provider limit is not known and no share for this snapshot may be accepted.
   */
  shiftLimit?: number;
}

/**
 * Injected provider/job-manager boundary. The provider slice will supply a
 * durable, cached implementation; until then the default source has no work.
 */
export interface JobSource {
  snapshotFor(identity: RigIdentity, lane?: number): Promise<JobSnapshot>;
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
   * Eligibility is `shift > 0 || score <= job.thresholds.pool`, never a bare
   * `score <= threshold` comparison. Ranking is higher shift, then lower score.
   */
  score: bigint;
  /** Advanced frames reached by the child. Required for local acceptance. */
  shift?: number;
  /**
   * The parent network's rating on the child's task data, before mutation.
   * Required for non-root children; the recorded `job.parent.score` is not a
   * substitute. When absent, acceptance fails closed.
   */
  parent?: { score: bigint; shift: number };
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
  /**
   * Provider task-data shift limit for the job anchor. Required to reject a
   * child above the provider limit; absent means acceptance must fail closed.
   */
  shiftLimit?: number;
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
