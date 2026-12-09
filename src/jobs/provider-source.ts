import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import type { TaskArtifactStore } from "../mining/artifacts.ts";
import { hexToBytes, sha256Hex } from "../mining/hash.ts";
import { assertServableJob } from "../mining/job.ts";
import { jobs } from "../mining/schema.ts";
import { type MiningStore, miningStore } from "../mining/store.ts";
import {
  type EpochState,
  type JobSnapshot,
  type JobSource,
  JobSourceUnavailableError,
  type MiningDifficulty,
  type MiningJob,
  type RigIdentity,
} from "../mining/types.ts";
import { ANN_BYTES } from "../protocol/constants.ts";
import { ulid } from "../protocol/ids.ts";
import type {
  AntAnchor,
  AntContext,
  AntRootAnn,
  AntTaskData,
  Assignments,
  ConditionalResponse,
  PoolAssignmentSeed,
} from "../provider/index.ts";
import {
  type AssignmentLeaseStore,
  deterministicIdentityOrder,
  PostgresAssignmentLeaseStore,
} from "./leases.ts";
import { providerJobIdentities } from "./schema.ts";
import {
  providerHashBytes,
  type StoredGlyphTaskArtifact,
  storeGlyphTaskArtifact,
} from "./task-artifact.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const UINT32_MAX = 4_294_967_295n;
const ROOT_PARENT_INDEX = 4_294_967_295;
const DEFAULT_ALGORITHM_VERSION = "1.0.0";

/** The provider reads the job manager needs. `ProviderClient` satisfies this. */
export interface ProviderJobReader {
  context(): Promise<ConditionalResponse<AntContext>>;
  assignments(): Promise<ConditionalResponse<Assignments>>;
  anchor(): Promise<AntAnchor>;
  taskData(anchorTick: number): Promise<AntTaskData>;
  rootAnn(identity: string): Promise<AntRootAnn>;
}

export interface ProviderJobSourceOptions {
  client: ProviderJobReader;
  artifactStore: TaskArtifactStore;
  /** Public API origin miners use to fetch artifacts, e.g. `https://api.pool.example`. */
  publicApiBaseUrl: string;
  miningStore?: Pick<MiningStore, "saveJob">;
  leaseStore?: AssignmentLeaseStore;
  database?: Db;
  clock?: () => number;
  /** Re-poll the provider at most this often while serving snapshots. */
  refreshIntervalMs?: number;
  /** Serve the last valid snapshot for this long when a refresh fails. */
  staleGraceMs?: number;
  /** Local job validity. The provider exposes no wall-clock epoch bounds. */
  jobTtlMs?: number;
  /** Identity leases are refreshed on every snapshot and expire after this. */
  leaseTtlMs?: number;
  /** Version advertised in `job.algorithm`; the deployed bpp9000 scorer's build. */
  algorithmVersion?: string;
  /** Fail closed without issuing jobs when the scorer is not ready. */
  scorerReady?: () => Promise<boolean>;
}

interface ProviderState {
  context: AntContext;
  assignments: Assignments;
  anchor: AntAnchor;
  taskData: AntTaskData | null;
  seeds: PoolAssignmentSeed[];
  fetchedAt: number;
}

interface EpochFingerprint {
  spectrumDigest: string;
  topologyHash: string;
  dataHash: string;
}

function dataOf<T>(response: ConditionalResponse<T>, operation: string): T {
  if (response.notModified) {
    throw new JobSourceUnavailableError(`provider ${operation} returned 304 without an ETag`);
  }
  return response.data;
}

function isHex64(value: string | undefined): value is string {
  return typeof value === "string" && HEX64.test(value.toLowerCase());
}

function decodePublicKey(seed: PoolAssignmentSeed): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(seed.publicKey)) return null;
  const bytes = new Uint8Array(Buffer.from(seed.publicKey, "base64"));
  return bytes.byteLength === 32 ? bytes : null;
}

function phaseOf(context: AntContext): "open" | "mining" {
  return context.phase?.name === "mining" ? "mining" : "open";
}

/**
 * Provider-backed job source.
 *
 * Reads only provider state, derives jobs deterministically, persists them
 * through the shared mining store and never fabricates a job when provider or
 * scorer state is missing, inconsistent, or invalid.
 */
export class ProviderJobSource implements JobSource {
  readonly #client: ProviderJobReader;
  readonly #artifactStore: TaskArtifactStore;
  readonly #publicApiBaseUrl: string;
  readonly #miningStore: Pick<MiningStore, "saveJob">;
  readonly #leaseStore: AssignmentLeaseStore;
  readonly #database: Db;
  readonly #clock: () => number;
  readonly #refreshIntervalMs: number;
  readonly #staleGraceMs: number;
  readonly #jobTtlMs: number;
  readonly #leaseTtlMs: number;
  readonly #algorithmVersion: string;
  readonly #scorerReady: (() => Promise<boolean>) | undefined;

  #state: ProviderState | null = null;
  #refreshPromise: Promise<ProviderState> | null = null;
  readonly #rootAnn = new Map<string, Uint8Array>();
  readonly #artifacts = new Map<string, StoredGlyphTaskArtifact>();
  readonly #jobCache = new Map<string, MiningJob>();
  readonly #epochFingerprints = new Map<number, EpochFingerprint>();
  readonly #taskFingerprints = new Map<string, string>();
  readonly #pendingSnapshots = new Map<string, Promise<JobSnapshot>>();

  constructor(options: ProviderJobSourceOptions) {
    this.#client = options.client;
    this.#artifactStore = options.artifactStore;
    this.#publicApiBaseUrl = options.publicApiBaseUrl;
    this.#miningStore = options.miningStore ?? miningStore;
    this.#leaseStore =
      options.leaseStore ?? new PostgresAssignmentLeaseStore(options.database ?? undefined);
    this.#database = options.database ?? db;
    this.#clock = options.clock ?? Date.now;
    this.#refreshIntervalMs = options.refreshIntervalMs ?? 5_000;
    this.#staleGraceMs = options.staleGraceMs ?? 30_000;
    this.#jobTtlMs = options.jobTtlMs ?? 120_000;
    this.#leaseTtlMs = options.leaseTtlMs ?? Math.max(this.#refreshIntervalMs * 3, 60_000);
    this.#algorithmVersion = options.algorithmVersion ?? DEFAULT_ALGORITHM_VERSION;
    this.#scorerReady = options.scorerReady;
    if (this.#refreshIntervalMs <= 0 || this.#jobTtlMs <= 0 || this.#leaseTtlMs <= 0) {
      throw new JobSourceUnavailableError("job source durations must be positive");
    }
  }

  async snapshotFor(identity: RigIdentity): Promise<JobSnapshot> {
    const key = `${identity.userId}:${identity.rigId}`;
    const pending = this.#pendingSnapshots.get(key);
    if (pending) return await pending;
    const snapshot = this.#snapshotFor(identity).finally(() => {
      this.#pendingSnapshots.delete(key);
    });
    this.#pendingSnapshots.set(key, snapshot);
    return await snapshot;
  }

  async #snapshotFor(identity: RigIdentity): Promise<JobSnapshot> {
    const now = this.#clock();
    const state = await this.#refresh(now);
    const epoch = this.#epochState(state, now);
    const difficulty = this.#difficulty(state);
    const empty: JobSnapshot = { epoch, job: null, difficulty };

    if (phaseOf(state.context) !== "mining" || state.anchor.status !== "ok" || !state.taskData) {
      return empty;
    }
    if (this.#scorerReady && !(await this.#scorerReady())) {
      return empty;
    }

    const seed = await this.#leaseIdentity(state, identity, now);
    if (!seed) return empty;

    const rootAnn = await this.#rootAnnBytes(state, seed);
    const artifact = await this.#taskArtifact(state);
    const job = await this.#jobFor(state, epoch, seed, rootAnn, artifact, identity, now);
    return {
      epoch,
      job,
      difficulty,
      epochMiningSeed: hexToBytes(artifact.bundle.spectrumDigest),
    };
  }

  #epochState(state: ProviderState, now: number): EpochState {
    return {
      epoch: state.context.epoch,
      phase: phaseOf(state.context),
      startsAt: now,
      endsAt: now + Math.max(this.#jobTtlMs, this.#refreshIntervalMs * 2),
    };
  }

  #difficulty(state: ProviderState): MiningDifficulty | null {
    const pool = BigInt(state.context.threshold);
    const network = BigInt(state.context.advanceThreshold);
    if (pool <= 0n || network <= 0n) return null;
    return { pool, network, effectiveFrom: state.fetchedAt };
  }

  async #refresh(now: number): Promise<ProviderState> {
    if (this.#state && now - this.#state.fetchedAt < this.#refreshIntervalMs) {
      return this.#state;
    }
    if (this.#refreshPromise) return await this.#refreshPromise;

    const promise = this.#fetchState(now);
    this.#refreshPromise = promise;
    try {
      const state = await promise;
      this.#state = state;
      await this.#retireStaleJobs(state, now);
      this.#pruneCaches(state);
      return state;
    } catch (error) {
      if (this.#state && now - this.#state.fetchedAt <= this.#staleGraceMs) {
        return this.#state;
      }
      if (error instanceof JobSourceUnavailableError) throw error;
      throw new JobSourceUnavailableError(
        `provider state is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (this.#refreshPromise === promise) this.#refreshPromise = null;
    }
  }

  async #fetchState(now: number): Promise<ProviderState> {
    const [contextResponse, assignmentsResponse, anchor] = await Promise.all([
      this.#client.context(),
      this.#client.assignments(),
      this.#client.anchor(),
    ]);
    const context = dataOf(contextResponse, "context");
    const assignments = dataOf(assignmentsResponse, "assignments");

    if (context.mode !== "live") {
      throw new JobSourceUnavailableError("provider context is not in live mode");
    }
    if (assignments.epoch !== context.epoch || anchor.epoch !== context.epoch) {
      throw new JobSourceUnavailableError(
        `provider epoch disagreement: context=${context.epoch} assignments=${assignments.epoch} anchor=${anchor.epoch}`,
      );
    }
    if (!Number.isSafeInteger(context.threshold) || context.threshold <= 0) {
      throw new JobSourceUnavailableError("provider threshold is missing or not positive");
    }
    if (!Number.isSafeInteger(context.advanceThreshold) || context.advanceThreshold <= 0) {
      throw new JobSourceUnavailableError("provider advance threshold is missing or not positive");
    }
    if (
      !isHex64(context.spectrumDigest) ||
      !isHex64(context.topologyHash) ||
      !isHex64(context.dataHash)
    ) {
      throw new JobSourceUnavailableError("provider epoch hashes are malformed");
    }
    if (context.nonceRules.kMin > context.nonceRules.kMax) {
      throw new JobSourceUnavailableError("provider nonce rules are inverted");
    }

    this.#assertEpochFingerprint(context);

    const seeds: PoolAssignmentSeed[] = [];
    for (const seed of assignments.seeds ?? []) {
      if (!seed.live || !seed.shouldMineFor) continue;
      if (seed.identity.length !== 60) continue;
      if (!decodePublicKey(seed)) continue;
      seeds.push(seed);
    }
    seeds.sort((left, right) => {
      if (left.priority !== right.priority) return left.priority - right.priority;
      return left.identity.localeCompare(right.identity);
    });

    let taskData: AntTaskData | null = null;
    if (phaseOf(context) === "mining" && anchor.status === "ok") {
      const anchorTick = anchor.tick;
      if (typeof anchorTick !== "number" || !isHex64(anchor.digest)) {
        throw new JobSourceUnavailableError("provider anchor is malformed");
      }
      taskData = await this.#client.taskData(anchorTick);
      if (!taskData.valid) {
        throw new JobSourceUnavailableError("provider task data is not valid for the anchor");
      }
      if (taskData.epoch !== context.epoch || taskData.anchorTick !== anchorTick) {
        throw new JobSourceUnavailableError("provider task data does not match the epoch/anchor");
      }
      if (
        typeof taskData.targets !== "string" ||
        typeof taskData.shiftLimit !== "number" ||
        typeof taskData.baseHour !== "number"
      ) {
        throw new JobSourceUnavailableError("provider task data is incomplete");
      }
      if (
        taskData.targets.length !== 8_760 + taskData.shiftLimit ||
        !/^[01]*$/.test(taskData.targets)
      ) {
        throw new JobSourceUnavailableError("provider task targets are malformed");
      }
      const taskKey = `${context.epoch}:${anchorTick}`;
      const fingerprint = sha256Hex(
        new TextEncoder().encode(`${taskData.shiftLimit}:${taskData.baseHour}:${taskData.targets}`),
      );
      const previousTask = this.#taskFingerprints.get(taskKey);
      if (previousTask !== undefined && previousTask !== fingerprint) {
        throw new JobSourceUnavailableError(
          `provider task data changed for epoch ${context.epoch} anchor ${anchorTick}`,
        );
      }
      this.#taskFingerprints.set(taskKey, fingerprint);
    }

    return { context, assignments, anchor, taskData, seeds, fetchedAt: now };
  }

  #assertEpochFingerprint(context: AntContext): void {
    const fingerprint: EpochFingerprint = {
      spectrumDigest: context.spectrumDigest.toLowerCase(),
      topologyHash: context.topologyHash.toLowerCase(),
      dataHash: context.dataHash.toLowerCase(),
    };
    const previous = this.#epochFingerprints.get(context.epoch);
    if (previous) {
      if (
        previous.spectrumDigest !== fingerprint.spectrumDigest ||
        previous.topologyHash !== fingerprint.topologyHash ||
        previous.dataHash !== fingerprint.dataHash
      ) {
        throw new JobSourceUnavailableError(
          `provider epoch ${context.epoch} hashes changed within the epoch`,
        );
      }
      return;
    }
    this.#epochFingerprints.set(context.epoch, fingerprint);
    for (const epoch of this.#epochFingerprints.keys()) {
      if (epoch < context.epoch) this.#epochFingerprints.delete(epoch);
    }
  }

  async #retireStaleJobs(state: ProviderState, now: number): Promise<void> {
    const at = new Date(now);
    const currentEpoch = state.context.epoch;
    // Only jobs this job manager created are cancelled; unrelated GPP rows with
    // the same epoch/anchor are left alone.
    const managed = () =>
      this.#database.select({ id: providerJobIdentities.jobId }).from(providerJobIdentities);

    if (phaseOf(state.context) !== "mining") {
      await this.#database
        .update(jobs)
        .set({ cancelledAt: at, cancelReason: "epoch_closed" })
        .where(
          and(isNull(jobs.cancelledAt), eq(jobs.epoch, currentEpoch), inArray(jobs.id, managed())),
        );
    } else if (state.anchor.status === "ok") {
      const anchorTick = state.anchor.tick;
      if (anchorTick === undefined) return;
      await this.#database
        .update(jobs)
        .set({ cancelledAt: at, cancelReason: "replaced" })
        .where(
          and(
            isNull(jobs.cancelledAt),
            or(
              lt(jobs.epoch, currentEpoch),
              and(eq(jobs.epoch, currentEpoch), lt(jobs.anchorTick, anchorTick)),
            ),
            inArray(jobs.id, managed()),
          ),
        );
    }

    await this.#database
      .update(jobs)
      .set({ cancelledAt: at, cancelReason: "expired" })
      .where(and(isNull(jobs.cancelledAt), lt(jobs.deadlineAt, at), inArray(jobs.id, managed())));
  }

  #pruneCaches(state: ProviderState): void {
    const epoch = state.context.epoch;
    const anchorTick = state.anchor.status === "ok" ? state.anchor.tick : null;
    for (const key of this.#jobCache.keys()) {
      const [jobEpoch, jobAnchor] = key.split(":", 2).map(Number);
      if (jobEpoch !== epoch || (anchorTick !== null && jobAnchor !== anchorTick)) {
        this.#jobCache.delete(key);
      }
    }
    if (this.#rootAnn.size > 512) this.#rootAnn.clear();
    if (this.#artifacts.size > 32) this.#artifacts.clear();
    if (this.#taskFingerprints.size > 32) {
      for (const key of this.#taskFingerprints.keys()) {
        if (!key.startsWith(`${epoch}:`)) this.#taskFingerprints.delete(key);
      }
    }
  }

  async #leaseIdentity(
    state: ProviderState,
    identity: RigIdentity,
    now: number,
  ): Promise<PoolAssignmentSeed | null> {
    const epoch = state.context.epoch;
    for (const seed of deterministicIdentityOrder(state.seeds, identity.rigId)) {
      const acquired = await this.#leaseStore.acquire({
        identity: seed.identity,
        epoch,
        rigId: identity.rigId,
        userId: identity.userId,
        now,
        ttlMs: this.#leaseTtlMs,
      });
      if (acquired) return seed;
    }
    // Fewer usable identities than rigs: rigs queue in a deterministic order
    // rather than sharing an identity concurrently.
    return null;
  }

  async #rootAnnBytes(state: ProviderState, seed: PoolAssignmentSeed): Promise<Uint8Array> {
    const key = `${state.context.epoch}:${seed.identity}`;
    const cached = this.#rootAnn.get(key);
    if (cached) return cached;

    const ann = await this.#client.rootAnn(seed.identity);
    if (ann.status !== "ok") {
      throw new JobSourceUnavailableError(
        `provider root ANN for ${seed.identity} is not available`,
      );
    }
    if (ann.identity !== seed.identity || ann.epoch !== state.context.epoch) {
      throw new JobSourceUnavailableError(
        `provider root ANN does not match the leased identity/epoch: expected ${seed.identity}/${state.context.epoch}, got ${ann.identity}/${ann.epoch}`,
      );
    }
    if (ann.annBytes !== ANN_BYTES) {
      throw new JobSourceUnavailableError(`provider root ANN must be ${ANN_BYTES} bytes`);
    }
    let decoded: Uint8Array;
    try {
      decoded = hexToBytes(ann.annHex);
    } catch {
      throw new JobSourceUnavailableError("provider root ANN is not hexadecimal");
    }
    if (decoded.byteLength !== ANN_BYTES || ann.annHex.length !== ANN_BYTES * 2) {
      throw new JobSourceUnavailableError("provider root ANN length does not match annBytes");
    }
    this.#rootAnn.set(key, decoded);
    return decoded;
  }

  async #taskArtifact(state: ProviderState): Promise<StoredGlyphTaskArtifact> {
    const context = state.context;
    const taskData = state.taskData;
    if (!taskData) {
      throw new JobSourceUnavailableError("provider task data is unavailable");
    }
    const key = [
      context.epoch,
      taskData.anchorTick,
      context.spectrumDigest,
      context.topologyHash,
      context.dataHash,
    ].join(":");
    const cached = this.#artifacts.get(key);
    if (cached) return cached;

    let artifact: StoredGlyphTaskArtifact;
    try {
      artifact = await storeGlyphTaskArtifact(this.#artifactStore, this.#publicApiBaseUrl, {
        epoch: context.epoch,
        anchorTick: taskData.anchorTick,
        shiftLimit: taskData.shiftLimit ?? 0,
        baseHour: taskData.baseHour ?? 0,
        targets: taskData.targets ?? "",
        spectrumDigest: context.spectrumDigest,
        topologyHash: context.topologyHash,
        dataHash: context.dataHash,
      });
    } catch (error) {
      throw new JobSourceUnavailableError(
        `task artifact is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.#artifacts.set(key, artifact);
    return artifact;
  }

  async #jobFor(
    state: ProviderState,
    epoch: EpochState,
    seed: PoolAssignmentSeed,
    rootAnn: Uint8Array,
    artifact: StoredGlyphTaskArtifact,
    identity: RigIdentity,
    now: number,
  ): Promise<MiningJob> {
    const taskData = state.taskData;
    if (!taskData) throw new JobSourceUnavailableError("provider task data is unavailable");
    const cacheKey = `${state.context.epoch}:${state.anchor.tick}:${seed.identity}`;
    const cached = this.#jobCache.get(cacheKey);
    if (cached && cached.deadline > now) return cached;

    const publicKey = decodePublicKey(seed);
    if (!publicKey) {
      throw new JobSourceUnavailableError("provider assignment public key is malformed");
    }
    const anchorTick = state.anchor.tick;
    const anchorDigestHex = state.anchor.digest;
    if (typeof anchorTick !== "number" || !isHex64(anchorDigestHex)) {
      throw new JobSourceUnavailableError("provider anchor is malformed");
    }
    const anchorDigest = hexToBytes(anchorDigestHex);

    const job: MiningJob = {
      jobId: ulid(now),
      epoch: epoch.epoch,
      issuedAt: now,
      deadline: now + this.#jobTtlMs,
      anchor: { tick: anchorTick, digest: anchorDigest },
      // GPP/1 `seed` is the bpp9000 identity public key used by the scorer for
      // ant scoring. The epoch mining seed is the artifact's spectrumDigest.
      seed: publicKey,
      parent: { tick: 0, index: ROOT_PARENT_INDEX, score: UINT32_MAX, ann: rootAnn },
      task: {
        topologyHash: providerHashBytes(state.context.topologyHash),
        dataHash: providerHashBytes(state.context.dataHash),
        artifactUrl: artifact.url,
        artifactSha256: providerHashBytes(artifact.sha256),
        sizeBytes: artifact.sizeBytes,
      },
      thresholds: {
        pool: BigInt(state.context.threshold),
        network: BigInt(state.context.advanceThreshold),
      },
      nonce: {
        min: BigInt(state.context.nonceRules.kMin),
        max: BigInt(state.context.nonceRules.kMax),
      },
      algorithm: { id: "bpp9000", version: this.#algorithmVersion },
    };
    assertServableJob(job);

    if (cached) {
      await this.#database
        .update(jobs)
        .set({ cancelledAt: new Date(now), cancelReason: "replaced" })
        .where(and(eq(jobs.id, cached.jobId), isNull(jobs.cancelledAt)));
    }

    await this.#miningStore.saveJob(job, identity.userId, epoch);
    await this.#database
      .insert(providerJobIdentities)
      .values({
        jobId: job.jobId,
        identity: seed.identity,
        epoch: job.epoch,
        rigId: identity.rigId,
        userId: identity.userId,
        anchorTick: job.anchor.tick,
        poolThreshold: job.thresholds.pool.toString(),
      })
      .onConflictDoNothing({ target: providerJobIdentities.jobId });

    const mapped = await this.#database
      .select({
        identity: providerJobIdentities.identity,
        pooledScore: providerJobIdentities.poolThreshold,
      })
      .from(providerJobIdentities)
      .where(eq(providerJobIdentities.jobId, job.jobId))
      .limit(1);
    const row = mapped[0];
    if (!row || row.identity !== seed.identity || BigInt(row.pooledScore) !== job.thresholds.pool) {
      throw new JobSourceUnavailableError(
        `job ${job.jobId} identity mapping could not be persisted`,
      );
    }

    this.#jobCache.set(cacheKey, job);
    return job;
  }
}

export function createProviderJobSource(options: ProviderJobSourceOptions): ProviderJobSource {
  return new ProviderJobSource(options);
}
