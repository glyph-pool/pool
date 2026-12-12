import { and, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import {
  type EngineJobParent,
  type EngineJobRequest,
  type EngineJobSelection,
  type EngineJobSource,
  normalizeEngineSelection,
} from "../engine/job-source.ts";
import type { TaskArtifactStore } from "../mining/artifacts.ts";
import { hexToBytes, sha256Hex } from "../mining/hash.ts";
import { assertServableJob, MAX_SHIFT, ROOT_PARENT_INDEX } from "../mining/job.ts";
import { jobs, shares } from "../mining/schema.ts";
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
  AntParentAnn,
  AntRootAnn,
  AntTaskData,
  AntTree,
  AntTreeNode,
  Assignments,
  ConditionalResponse,
  PoolAssignmentSeed,
} from "../provider/index.ts";
import { metrics } from "../observability/metrics.ts";
import { type AssignmentLeaseStore, PostgresAssignmentLeaseStore } from "./leases.ts";
import {
  type AllocationPolicy,
  orderIdentityCandidates,
  type ParentPolicy,
  parentComparator,
  parentPolicyForIdentity,
} from "./policy.ts";
import { providerAssignments, providerJobIdentities, providerParentStates } from "./schema.ts";
import {
  orderCohortCandidates,
  orderExploreCandidates,
  planCohort,
  type ScoreView,
} from "./strategy.ts";
import {
  providerHashBytes,
  type StoredGlyphTaskArtifact,
  storeGlyphTaskArtifact,
} from "./task-artifact.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const UINT32_MAX = 4_294_967_295n;
// Rotate before the deadline so a ready session receives its successor while
// the current walk is still valid. The old job keeps accepting shares for a
// short grace window instead of being cancelled the moment a successor exists.
const JOB_ROTATION_LEAD_MS = 15_000;
const JOB_GRACE_MS = 15_000;
const DEFAULT_ALGORITHM_VERSION = "1.0.0";
const ROOT_SENTINEL = { tick: 0, index: ROOT_PARENT_INDEX } as const;

/** The provider reads the job manager needs. `ProviderClient` satisfies this. */
export interface ProviderJobReader {
  context(): Promise<ConditionalResponse<AntContext>>;
  assignments(): Promise<ConditionalResponse<Assignments>>;
  anchor(): Promise<AntAnchor>;
  taskData(anchorTick: number): Promise<AntTaskData>;
  rootAnn(identity: string): Promise<AntRootAnn>;
  tree(identity: string, options?: { cursor?: number }): Promise<ConditionalResponse<AntTree>>;
  parentAnn(tick: number, index: number): Promise<AntParentAnn>;
}

/**
 * Pool-local depth policy. These limits are not consensus rules; they keep the
 * pool's own work bounded and prefer parents that can still advance the frame.
 */
export interface ProviderParentPolicy {
  /**
   * Tree pages read per identity per snapshot; 64 nodes per page. The first
   * build warms a bounded candidate cache until the tree end is reached; later
   * builds probe the tail for newly committed nodes. Default 16.
   */
  maxTreePages?: number;
  /**
   * Maximum effective children per parent, counting both the provider's
   * observed `childCount` and jobs this pool issued. Default 1.
   */
  maxParentChildren?: number;
  /** Maximum parent depth; a child is `parent.depth + 1`. Default 4096. */
  maxDepth?: number;
  /** Parent ANN candidates tried before giving up. Default 3. */
  maxParentAttempts?: number;
  /** Minimum spacing between new jobs for one identity. Default `refreshIntervalMs`. */
  identityJobIntervalMs?: number;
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
  /** Pool-local breadth/depth policy; defaults are conservative. */
  parentPolicy?: ProviderParentPolicy;
  /** Identity allocation strategy; coverage rotates the 180 assignments. */
  allocationPolicy?: AllocationPolicy;
  /** Split lanes between focus and coverage allocation for an A/B experiment. */
  allocationAbSplit?: boolean;
  /** Consecutive jobs one focus identity receives before rotation. */
  focusJobs?: number;
  /** Dynamic cohort size; only scored identities above target enter it. */
  cohortSize?: number;
  /** Percentage of worker lanes assigned to the cohort. */
  cohortSharePercent?: number;
  /** Target best score for cohort completion. */
  targetScore?: number;
  /** Number of worker lanes used to compute the cohort/explore split. */
  workerLanes?: number;
  /** Split lanes into best/easy parent policies for an A/B experiment. */
  parentAbSplit?: boolean;
  /** Identities to lease first on every lane (operator pin list). */
  pinnedIdentities?: readonly string[];
  /** Allow unpinned empty-tree identities to bootstrap from the virtual root. */
  allowUnpinnedRoot?: boolean;
  /**
   * Optional engine hook that picks the parent for an identity's next job.
   * When it has no selection (or fails/returns something unverifiable) the
   * provider-selected parent is used. It never changes leases, deadlines or
   * durable job reuse.
   */
  engine?: EngineJobSource;
}

interface ProviderState {
  context: AntContext;
  assignments: Assignments;
  anchor: AntAnchor;
  taskData: AntTaskData | null;
  seeds: PoolAssignmentSeed[];
  fetchedAt: number;
  /** True only when a failed refresh served this cached state inside the grace. */
  stale: boolean;
}

interface EpochFingerprint {
  spectrumDigest: string;
  topologyHash: string;
  dataHash: string;
}

interface SelectedParent {
  tick: number;
  index: number;
  score: bigint;
  shift: number;
  depth: number | null;
  childCount: number | null;
  anchorTick: number | null;
  ann: Uint8Array;
}

interface TreeCandidate {
  node: AntTreeNode;
  headroom: boolean;
  effectiveChildren: number;
}

interface TreeScanState {
  epoch: number;
  identity: string;
  /** Next page to read while a forward scan is in progress. */
  cursor: number | undefined;
  /** Cursor of the last page read, used to probe for newly committed nodes. */
  lastPageCursor: number | undefined;
  atEnd: boolean;
  /** Whether the provider returned any node for this identity/epoch. */
  observedNodes: boolean;
  nodes: Map<string, AntTreeNode>;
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

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Qubic epochs close Wednesday 12:00 UTC. The provider exposes no wall-clock
 * bounds, so derive the current week from that fixed schedule. The phase still
 * comes from the provider; these bounds are for operator progress only.
 */
export function qubicEpochWindow(now: number): { startsAt: number; endsAt: number } {
  const date = new Date(now);
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 12, 0, 0, 0);
  const daysUntilWednesday = (3 - date.getUTCDay() + 7) % 7;
  let endsAt = end + daysUntilWednesday * DAY_MS;
  if (endsAt <= now) endsAt += WEEK_MS;
  return { startsAt: endsAt - WEEK_MS, endsAt };
}

function phaseOf(context: AntContext): "open" | "mining" {
  return context.phase?.name === "mining" ? "mining" : "open";
}

function isSafeNonNegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** A tree node is only usable when every field the policy reads is well formed. */
function isUsableTreeNode(node: AntTreeNode): boolean {
  return (
    isSafeNonNegative(node.selfTick) &&
    isSafeNonNegative(node.selfIndex) &&
    isSafeNonNegative(node.parentTick) &&
    isSafeNonNegative(node.parentIndex) &&
    isSafeNonNegative(node.score) &&
    isSafeNonNegative(node.shift) &&
    node.shift <= MAX_SHIFT &&
    isSafeNonNegative(node.childCount) &&
    isSafeNonNegative(node.anchorTick) &&
    node.anchorTick <= node.selfTick &&
    isSafeNonNegative(node.depth) &&
    node.depth >= 1
  );
}

/** The engine's parent in the shape the durable parent record and job expect. */
function parentFromEngine(parent: EngineJobParent): SelectedParent {
  return {
    tick: parent.tick,
    index: parent.index,
    score: parent.score,
    shift: parent.shift,
    depth: parent.depth ?? null,
    childCount: parent.childCount ?? null,
    anchorTick: parent.anchorTick ?? null,
    ann: parent.ann,
  };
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
  readonly #engine: EngineJobSource | undefined;
  readonly #maxTreePages: number;
  readonly #maxParentChildren: number;
  readonly #maxDepth: number;
  readonly #maxParentAttempts: number;
  readonly #identityJobIntervalMs: number;
  readonly #allocationPolicy: AllocationPolicy;
  readonly #allocationAbSplit: boolean;
  readonly #focusJobs: number;
  readonly #cohortSize: number;
  readonly #cohortSharePercent: number;
  readonly #targetScore: number;
  readonly #workerLanes: number;
  readonly #parentAbSplit: boolean;
  readonly #pinnedIdentities: ReadonlySet<string>;
  readonly #allowUnpinnedRoot: boolean;

  #state: ProviderState | null = null;
  #usageEpoch = -1;
  #scoreEpoch = -1;
  #scoresAt = 0;
  readonly #identityBest = new Map<string, number>();
  readonly #identityUsage = new Map<string, number>();
  readonly #laneLineage = new Map<string, { identity: string; jobs: number; deadline: number }>();
  #refreshPromise: Promise<ProviderState> | null = null;
  /**
   * Set by a provider SSE phase/anchor event. The next refresh bypasses the
   * poll interval; an in-flight refresh consumes the flag for the next call so
   * the stale-grace state is never dropped mid-fetch.
   */
  #refreshRequested = false;
  readonly #rootAnn = new Map<string, Uint8Array>();
  readonly #parentAnn = new Map<string, Uint8Array>();
  readonly #lastJobAt = new Map<string, number>();
  readonly #treeScans = new Map<string, TreeScanState>();
  readonly #treeKnown = new Set<string>();
  readonly #identityLocks = new Map<string, Promise<void>>();
  readonly #artifacts = new Map<string, StoredGlyphTaskArtifact>();
  readonly #jobCache = new Map<string, { job: MiningJob; userId: string }>();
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
    this.#engine = options.engine;
    const policy = options.parentPolicy ?? {};
    this.#maxTreePages = policy.maxTreePages ?? 16;
    this.#maxParentChildren = policy.maxParentChildren ?? 1;
    this.#maxDepth = policy.maxDepth ?? 4_096;
    this.#maxParentAttempts = policy.maxParentAttempts ?? 3;
    this.#identityJobIntervalMs = policy.identityJobIntervalMs ?? this.#refreshIntervalMs;
    this.#allocationPolicy = options.allocationPolicy ?? "greedy";
    this.#allocationAbSplit = options.allocationAbSplit ?? false;
    this.#focusJobs = Math.max(1, Math.floor(options.focusJobs ?? 20));
    this.#cohortSize = Math.max(1, Math.floor(options.cohortSize ?? 20));
    this.#cohortSharePercent = Math.min(
      100,
      Math.max(1, Math.floor(options.cohortSharePercent ?? 70)),
    );
    this.#targetScore = Math.max(0, Math.floor(options.targetScore ?? 3800));
    this.#workerLanes = Math.max(1, Math.floor(options.workerLanes ?? 7));
    this.#parentAbSplit = options.parentAbSplit ?? false;
    this.#pinnedIdentities = new Set(
      (options.pinnedIdentities ?? []).filter((identity) => identity.length === 60),
    );
    this.#allowUnpinnedRoot = options.allowUnpinnedRoot ?? true;
    if (this.#refreshIntervalMs <= 0 || this.#jobTtlMs <= 0 || this.#leaseTtlMs <= 0) {
      throw new JobSourceUnavailableError("job source durations must be positive");
    }
    if (
      !Number.isInteger(this.#maxTreePages) ||
      this.#maxTreePages <= 0 ||
      !Number.isInteger(this.#maxParentChildren) ||
      this.#maxParentChildren <= 0 ||
      !Number.isInteger(this.#maxDepth) ||
      this.#maxDepth <= 0 ||
      !Number.isInteger(this.#maxParentAttempts) ||
      this.#maxParentAttempts <= 0 ||
      !Number.isInteger(this.#identityJobIntervalMs) ||
      this.#identityJobIntervalMs < 0
    ) {
      throw new JobSourceUnavailableError("parent policy limits must be positive integers");
    }
  }

  async snapshotFor(identity: RigIdentity, lane = 0): Promise<JobSnapshot> {
    const key = `${identity.userId}:${identity.rigId}:${lane}`;
    const pending = this.#pendingSnapshots.get(key);
    if (pending) return await pending;
    const snapshot = this.#snapshotFor(identity, lane).finally(() => {
      this.#pendingSnapshots.delete(key);
    });
    this.#pendingSnapshots.set(key, snapshot);
    return await snapshot;
  }

  async #withIdentityLock<T>(identityValue: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#identityLocks.get(identityValue) ?? Promise.resolve();
    const current = previous.then(work, work);
    const barrier = current.then(
      () => undefined,
      () => undefined,
    );
    this.#identityLocks.set(identityValue, barrier);
    try {
      return await current;
    } finally {
      if (this.#identityLocks.get(identityValue) === barrier) {
        this.#identityLocks.delete(identityValue);
      }
    }
  }

  async #snapshotFor(identity: RigIdentity, lane: number): Promise<JobSnapshot> {
    const now = this.#clock();
    const state = await this.#refresh(now);
    const epoch = this.#epochState(state, now);
    const difficulty = this.#difficulty(state);
    const empty: JobSnapshot = { epoch, job: null, difficulty };

    if (phaseOf(state.context) !== "mining" || state.anchor.status !== "ok" || !state.taskData) {
      return empty;
    }
    if (!this.#anchorIsFresh(state)) return empty;
    if (this.#scorerReady && !(await this.#scorerReady())) {
      return empty;
    }

    const artifact = await this.#taskArtifact(state);
    const shiftLimit = state.taskData.shiftLimit;
    if (shiftLimit === undefined) return empty;

    // An identity whose provider tree has no safe parent must not pin the rig
    // forever. Try a bounded set of identities and release the ones that
    // cannot produce work, so the next refresh can use a different tree.
    const excluded = new Set<string>();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const seed = await this.#leaseIdentity(state, identity, lane, now, excluded);
      if (!seed) return empty;
      const job = await this.#withIdentityLock(seed.identity, () =>
        this.#jobFor(
          state,
          epoch,
          seed,
          artifact,
          identity,
          lane,
          shiftLimit,
          now,
          state.stale,
        ),
      );
      if (job) {
        return {
          epoch,
          job,
          difficulty,
          epochMiningSeed: hexToBytes(artifact.bundle.spectrumDigest),
          shiftLimit,
        };
      }
      excluded.add(seed.identity);
      await this.#leaseStore.release(seed.identity, state.context.epoch, identity.rigId, lane);
    }
    return empty;
  }

  /**
   * The anchor must not be in the future and must be inside the provider
   * freshness window. A stale anchor forfeits deposits, so no job is issued.
   */
  #anchorIsFresh(state: ProviderState): boolean {
    const anchorTick = state.anchor.tick;
    const context = state.context;
    if (typeof anchorTick !== "number" || !Number.isSafeInteger(anchorTick)) return false;
    if (!Number.isSafeInteger(context.tick) || anchorTick > context.tick) return false;
    const window = context.freshnessWindowTicks;
    if (!Number.isSafeInteger(window) || window <= 0) return false;
    return context.tick - anchorTick <= window;
  }

  #epochState(state: ProviderState, now: number): EpochState {
    const window = qubicEpochWindow(now);
    return {
      epoch: state.context.epoch,
      phase: phaseOf(state.context),
      startsAt: window.startsAt,
      endsAt: window.endsAt,
    };
  }

  #difficulty(state: ProviderState): MiningDifficulty | null {
    const pool = BigInt(state.context.threshold);
    const network = BigInt(state.context.advanceThreshold);
    if (pool <= 0n || network <= 0n) return null;
    return { pool, network, effectiveFrom: state.fetchedAt };
  }

  /** Ask the next snapshot to refresh instead of waiting for the poll interval. */
  requestRefresh(): void {
    this.#refreshRequested = true;
  }

  /** Provider state fetch time; null until the first successful refresh. */
  lastFetchedAt(): number | null {
    return this.#state?.fetchedAt ?? null;
  }

  async #refresh(now: number): Promise<ProviderState> {
    const forced = this.#refreshRequested;
    if (!forced && this.#state && now - this.#state.fetchedAt < this.#refreshIntervalMs) {
      return this.#state;
    }
    if (this.#refreshPromise) return await this.#refreshPromise;
    this.#refreshRequested = false;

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
        return { ...this.#state, stale: true };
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

    await this.#persistAssignments(context.epoch, assignments.seeds ?? [], now);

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
      if (!Number.isInteger(taskData.shiftLimit) || taskData.shiftLimit > MAX_SHIFT) {
        throw new JobSourceUnavailableError(
          `provider shift limit must be an integer in 0..${MAX_SHIFT}`,
        );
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

    return { context, assignments, anchor, taskData, seeds, fetchedAt: now, stale: false };
  }

  async #persistAssignments(
    epoch: number,
    seeds: NonNullable<Assignments["seeds"]>,
    now: number,
  ): Promise<void> {
    const rows = seeds
      .filter((seed) => seed.identity.length === 60)
      .map((seed) => ({
        identity: seed.identity,
        epoch,
        live: seed.live,
        qualified: seed.qualified,
        shouldMineFor: seed.shouldMineFor,
        node: seed.node,
        priority: seed.priority,
        effectiveBcScore: seed.effectiveBcScore,
        updatedAt: new Date(now),
      }));
    try {
      if (rows.length > 0) {
        await this.#database
          .insert(providerAssignments)
          .values(rows)
          .onConflictDoUpdate({
            target: [providerAssignments.identity, providerAssignments.epoch],
            set: {
              live: sql`excluded.live`,
              qualified: sql`excluded.qualified`,
              shouldMineFor: sql`excluded.should_mine_for`,
              node: sql`excluded.node`,
              priority: sql`excluded.priority`,
              effectiveBcScore: sql`excluded.effective_bc_score`,
              updatedAt: sql`excluded.updated_at`,
            },
          });
      }
      const identities = rows.map((row) => row.identity);
      await this.#database
        .delete(providerAssignments)
        .where(
          identities.length === 0
            ? eq(providerAssignments.epoch, epoch)
            : and(
                eq(providerAssignments.epoch, epoch),
                notInArray(providerAssignments.identity, identities),
              ),
        );
    } catch {
      // Provider truth still drives jobs when the dashboard snapshot cannot be
      // written; the next refresh retries it.
    }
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
    const mining = phaseOf(state.context) === "mining";

    // Only jobs this job manager created are cancelled. A correlated EXISTS
    // probes the mapping by primary key, so the sweep cost follows the jobs that
    // match the indexes rather than materialising every persisted mapping on
    // every refresh.
    const managed = exists(
      this.#database
        .select({ jobId: providerJobIdentities.jobId })
        .from(providerJobIdentities)
        .where(eq(providerJobIdentities.jobId, jobs.id)),
    );

    // A job is issued with an anchor that was fresh at issue time and stays
    // servable for its TTL. Anchor ticks advance every second; retiring a job
    // as soon as the provider anchor moves makes every share on that job stale
    // within one tick. Only epoch closure and the job deadline retire work.
    const cancelReason = sql`case
      when ${jobs.epoch} < ${currentEpoch} then 'replaced'
      ${mining ? sql`` : sql`when ${jobs.epoch} = ${currentEpoch} then 'epoch_closed'`}
      else 'expired'
    end`;
    const stale = or(
      lt(jobs.epoch, currentEpoch),
      mining ? undefined : eq(jobs.epoch, currentEpoch),
      lt(jobs.deadlineAt, at),
    );

    await this.#database
      .update(jobs)
      .set({ cancelledAt: at, cancelReason })
      .where(and(isNull(jobs.cancelledAt), managed, stale));
  }

  #pruneCaches(state: ProviderState): void {
    const epoch = state.context.epoch;
    for (const key of this.#jobCache.keys()) {
      const jobEpoch = Number(key.split(":", 1)[0]);
      if (jobEpoch !== epoch) {
        this.#jobCache.delete(key);
      }
    }
    if (this.#rootAnn.size > 512) this.#rootAnn.clear();
    for (const key of this.#parentAnn.keys()) {
      if (!key.startsWith(`${epoch}:`)) this.#parentAnn.delete(key);
    }
    for (const key of this.#lastJobAt.keys()) {
      if (!key.startsWith(`${epoch}:`)) this.#lastJobAt.delete(key);
    }
    for (const key of this.#treeScans.keys()) {
      if (!key.startsWith(`${epoch}:`)) this.#treeScans.delete(key);
    }
    if (this.#artifacts.size > 32) this.#artifacts.clear();
    if (this.#taskFingerprints.size > 32) {
      for (const key of this.#taskFingerprints.keys()) {
        if (!key.startsWith(`${epoch}:`)) this.#taskFingerprints.delete(key);
      }
    }
  }

  async #refreshIdentityUsage(epoch: number): Promise<void> {
    if (this.#usageEpoch === epoch) return;
    if (this.#usageEpoch !== null) this.#treeKnown.clear();
    const rows = await this.#database
      .select({
        identity: providerJobIdentities.identity,
        jobs: sql<number>`count(*)::int`,
      })
      .from(providerJobIdentities)
      .where(eq(providerJobIdentities.epoch, epoch))
      .groupBy(providerJobIdentities.identity);
    this.#identityUsage.clear();
    for (const row of rows) this.#identityUsage.set(row.identity, Number(row.jobs));
    this.#laneLineage.clear();
    this.#usageEpoch = epoch;
  }

  #laneKey(rigId: string, lane: number): string {
    return `${rigId}:${lane}`;
  }

  #allocationForLane(lane: number): AllocationPolicy {
    if (this.#allocationPolicy === "cohort") {
      const cohortLanes = Math.max(
        1,
        Math.round((this.#workerLanes * this.#cohortSharePercent) / 100),
      );
      return lane < cohortLanes ? "cohort" : "explore";
    }
    if (!this.#allocationAbSplit) return this.#allocationPolicy;
    return lane < 3 ? "focus" : "coverage";
  }

  #parentPolicy(lane: number, identityValue: string): ParentPolicy {
    const allocation = this.#allocationForLane(lane);
    if (allocation === "cohort") return "best";
    if (allocation === "explore") return "easy";
    return parentPolicyForIdentity(identityValue, this.#parentAbSplit);
  }

  async #refreshIdentityScores(identityEpoch: number, now: number): Promise<void> {
    if (this.#scoreEpoch === identityEpoch && now - this.#scoresAt < 15_000) return;
    const rows = await this.#database
      .select({
        identity: providerJobIdentities.identity,
        best: sql<number | null>`min(${shares.score})::int`,
      })
      .from(providerJobIdentities)
      .innerJoin(shares, eq(shares.jobId, providerJobIdentities.jobId))
      .where(
        and(
          eq(providerJobIdentities.epoch, identityEpoch),
          eq(shares.status, "accepted"),
          eq(shares.final, true),
        ),
      )
      .groupBy(providerJobIdentities.identity);
    this.#identityBest.clear();
    for (const row of rows) {
      if (row.best !== null) this.#identityBest.set(row.identity, Number(row.best));
    }
    this.#scoreEpoch = identityEpoch;
    this.#scoresAt = now;
  }

  #recordIdentityUse(identityValue: string, rigId: string, lane: number, deadline: number): void {
    this.#identityUsage.set(identityValue, (this.#identityUsage.get(identityValue) ?? 0) + 1);
    const key = this.#laneKey(rigId, lane);
    const current = this.#laneLineage.get(key);
    this.#laneLineage.set(key, {
      identity: identityValue,
      jobs: current?.identity === identityValue ? current.jobs + 1 : 1,
      deadline,
    });
  }

  async #leaseIdentity(
    state: ProviderState,
    identity: RigIdentity,
    lane: number,
    now: number,
    excluded: ReadonlySet<string> = new Set(),
  ): Promise<PoolAssignmentSeed | null> {
    const epoch = state.context.epoch;
    const laneAllocation = this.#allocationForLane(lane);
    if (laneAllocation !== "greedy") {
      await this.#refreshIdentityUsage(epoch);
      if (laneAllocation === "cohort" || laneAllocation === "explore") {
        await this.#refreshIdentityScores(epoch, now);
      }
      {
        const key = this.#laneKey(identity.rigId, lane);
        const current = this.#laneLineage.get(key);
        if (current !== undefined) {
          const best = this.#identityBest.get(current.identity);
          const keepForCohort =
            laneAllocation === "cohort" &&
            best !== undefined &&
            best > this.#targetScore &&
            (this.#identityUsage.get(current.identity) ?? 0) < this.#focusJobs;
          const keepForQuota =
            laneAllocation === "focus" &&
            (this.#identityUsage.get(current.identity) ?? 0) < this.#focusJobs;
          if (now > current.deadline && !keepForQuota && !keepForCohort) {
            this.#laneLineage.delete(key);
          } else {
            const seed = state.seeds.find((item) => item.identity === current.identity);
            if (seed !== undefined && !excluded.has(seed.identity)) {
              const acquired = await this.#leaseStore.acquire({
                identity: seed.identity,
                epoch,
                rigId: identity.rigId,
                lane,
                userId: identity.userId,
                now,
                ttlMs: this.#leaseTtlMs,
              });
              if (acquired) return seed;
            }
            this.#laneLineage.delete(key);
          }
        }
      }
    }
    let ordered: typeof state.seeds;
    if (laneAllocation === "cohort" || laneAllocation === "explore") {
      const scoreRows: ScoreView[] = state.seeds.map((seed) => ({
        identity: seed.identity,
        bestScore: this.#identityBest.get(seed.identity) ?? null,
      }));
      const plan = planCohort(scoreRows, this.#cohortSize, this.#targetScore);
      ordered =
        laneAllocation === "cohort"
          ? orderCohortCandidates(state.seeds, plan.cohort, this.#identityBest)
          : orderExploreCandidates(state.seeds, plan.cohort, this.#identityUsage);
      if (ordered.length === 0 && laneAllocation === "cohort") {
        ordered = orderExploreCandidates(state.seeds, plan.cohort, this.#identityUsage);
      }
    } else {
      ordered = orderIdentityCandidates(state.seeds, laneAllocation, this.#identityUsage);
    }
    const tried = new Set<string>();
    const trySeed = async (seed: (typeof state.seeds)[number]) => {
      if (excluded.has(seed.identity) || tried.has(seed.identity)) return null;
      tried.add(seed.identity);
      const acquired = await this.#leaseStore.acquire({
        identity: seed.identity,
        epoch,
        rigId: identity.rigId,
        lane,
        userId: identity.userId,
        now,
        ttlMs: this.#leaseTtlMs,
      });
      return acquired ? seed : null;
    };
    // Operator pins are preferences, not exclusivity: after the pinned
    // identity is leased by one lane, other lanes fall through to the normal
    // allocation order so the rest of the rig stays busy.
    if (this.#pinnedIdentities.size > 0) {
      ordered = [
        ...ordered.filter((seed) => this.#pinnedIdentities.has(seed.identity)),
        ...ordered.filter((seed) => !this.#pinnedIdentities.has(seed.identity)),
      ];
    }
    if (this.#treeKnown.size > 0) {
      const pinned = ordered.filter((seed) => this.#pinnedIdentities.has(seed.identity));
      const known = ordered.filter(
        (seed) =>
          !this.#pinnedIdentities.has(seed.identity) && this.#treeKnown.has(seed.identity),
      );
      const rest = ordered.filter(
        (seed) =>
          !this.#pinnedIdentities.has(seed.identity) && !this.#treeKnown.has(seed.identity),
      );
      ordered = [...pinned, ...known, ...rest];
    }
    // Lanes may share an identity, so rotate the non-pinned order per lane.
    // Without this every lane acquires the same head identity and the rest of
    // the tree set is never touched.
    if (ordered.length > 1) {
      const pinned = ordered.filter((seed) => this.#pinnedIdentities.has(seed.identity));
      const rest = ordered.filter((seed) => !this.#pinnedIdentities.has(seed.identity));
      if (rest.length > 1) {
        let hash = 0x811c9dc5;
        const key = `${identity.rigId}:${lane}`;
        for (let index = 0; index < key.length; index += 1) {
          hash ^= key.charCodeAt(index);
          hash = Math.imul(hash, 0x01000193);
        }
        const offset = (hash >>> 0) % rest.length;
        ordered = [...pinned, ...rest.slice(offset), ...rest.slice(0, offset)];
      }
    }
    for (const seed of ordered) {
      const acquired = await trySeed(seed);
      if (acquired) return acquired;
    }
    // The cohort/focus subsets are preferences, not a capacity limit. If every
    // preferred identity is leased elsewhere, fall back to the remaining live
    // identities so a rig never leaves a GPU without a job.
    for (const seed of state.seeds) {
      const acquired = await trySeed(seed);
      if (acquired) return acquired;
    }
    // Fewer usable identities than rigs: rigs queue in a deterministic order
    // rather than sharing an identity concurrently.
    return null;
  }

  async #reuseLiveJob(
    epoch: number,
    identityValue: string,
    identity: RigIdentity,
    lane: number,
    now: number,
  ): Promise<MiningJob | null> {
    const rows = await this.#database
      .select({
        id: jobs.id,
        epoch: jobs.epoch,
        issuedAt: jobs.issuedAt,
        deadlineAt: jobs.deadlineAt,
        anchorTick: jobs.anchorTick,
        anchorDigest: jobs.anchorDigest,
        seed: jobs.seed,
        parentTick: jobs.parentTick,
        parentIndex: jobs.parentIndex,
        parentScore: jobs.parentScore,
        parentShift: jobs.parentShift,
        parentAnn: jobs.parentAnn,
        taskTopologyHash: jobs.taskTopologyHash,
        taskDataHash: jobs.taskDataHash,
        artifactUrl: jobs.artifactUrl,
        artifactSha256: jobs.artifactSha256,
        artifactSize: jobs.artifactSize,
        thresholdPool: jobs.thresholdPool,
        thresholdNetwork: jobs.thresholdNetwork,
        nonceMin: jobs.nonceMin,
        nonceMax: jobs.nonceMax,
        algorithmId: jobs.algorithmId,
        algorithmVersion: jobs.algorithmVersion,
      })
      .from(jobs)
      .innerJoin(providerJobIdentities, eq(providerJobIdentities.jobId, jobs.id))
      .where(
        and(
          eq(providerJobIdentities.identity, identityValue),
          eq(providerJobIdentities.epoch, epoch),
          eq(providerJobIdentities.lane, lane),
          eq(providerJobIdentities.userId, identity.userId),
          isNull(jobs.cancelledAt),
          isNull(jobs.supersededAt),
          // Retention nulls the ANN of completed jobs; such a row can never be
          // served or reused even if its deadline is still in the future.
          isNotNull(jobs.parentAnn),
          gt(jobs.deadlineAt, new Date(now + JOB_ROTATION_LEAD_MS)),
        ),
      )
      .orderBy(desc(jobs.issuedAt))
      .limit(1);
    const row = rows[0];
    if (!row || row.parentAnn === null) return null;
    if (row.algorithmId !== "bpp9000") return null;
    const job: MiningJob = {
      jobId: row.id,
      epoch: Number(row.epoch),
      issuedAt: row.issuedAt.getTime(),
      deadline: row.deadlineAt.getTime(),
      anchor: {
        tick: Number(row.anchorTick),
        digest: new Uint8Array(row.anchorDigest),
      },
      seed: new Uint8Array(row.seed),
      parent: {
        tick: Number(row.parentTick),
        index: Number(row.parentIndex),
        score: BigInt(row.parentScore),
        shift: row.parentShift,
        ann: new Uint8Array(row.parentAnn),
      },
      task: {
        topologyHash: new Uint8Array(row.taskTopologyHash),
        dataHash: new Uint8Array(row.taskDataHash),
        artifactUrl: row.artifactUrl,
        artifactSha256: new Uint8Array(row.artifactSha256),
        sizeBytes: Number(row.artifactSize),
      },
      thresholds: {
        pool: BigInt(row.thresholdPool),
        network: BigInt(row.thresholdNetwork),
      },
      nonce: {
        min: BigInt(row.nonceMin),
        max: BigInt(row.nonceMax),
      },
      algorithm: { id: "bpp9000", version: row.algorithmVersion },
    };
    assertServableJob(job);
    return job;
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
    artifact: StoredGlyphTaskArtifact,
    identity: RigIdentity,
    lane: number,
    shiftLimit: number,
    now: number,
    staleState: boolean,
  ): Promise<MiningJob | null> {
    const taskData = state.taskData;
    if (!taskData) throw new JobSourceUnavailableError("provider task data is unavailable");
    // A job is stable for its TTL. Anchor ticks advance while the miner is
    // working; rotating the job on every tick would reset the deadline and
    // throw away the walk the rig is already descending. The anchor carried by
    // the job remains inside the provider freshness window for the TTL.
    const cacheKey = `${state.context.epoch}:${seed.identity}:${lane}`;
    const cached = this.#jobCache.get(cacheKey);
    // The identity lease can be taken over by another rig after it expires; a
    // job persisted for the previous user must not be served to a new one.
    if (
      cached &&
      cached.userId === identity.userId &&
      // While provider state is stale no successor can be issued, so keep the
      // current walk until its own deadline; otherwise rotate ahead of it.
      cached.job.deadline > now + (staleState ? 0 : JOB_ROTATION_LEAD_MS)
    ) {
      return cached.job;
    }
    // A restart empties the in-memory cache but not the durable job. Reuse the
    // live job for this identity/lane instead of replacing it; otherwise every
    // share on the previous job is stale for no reason.
    const reused = await this.#reuseLiveJob(
      state.context.epoch,
      seed.identity,
      identity,
      lane,
      now,
    );
    if (reused) {
      this.#jobCache.set(cacheKey, { job: reused, userId: identity.userId });
      this.#lastJobAt.set(`${state.context.epoch}:${seed.identity}`, now);
      return reused;
    }
    // A cached snapshot inside the stale grace may only serve its existing job.
    // Issuing new work from provider state the pool cannot re-verify would
    // risk the deposit on a rotated anchor.
    if (staleState) return null;

    // One identity can effectively land one solution per tick; spacing job
    // issuance keeps the pool from churning parent ANNs and depositing work on
    // an identity that is still being submitted for the current anchor.
    const identityKey = `${state.context.epoch}:${seed.identity}`;
    const lastIssued = this.#lastJobAt.get(identityKey);
    if (lastIssued !== undefined && now - lastIssued < this.#identityJobIntervalMs) return null;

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

    // The engine may own the search line for this identity; otherwise the
    // provider tree decides. Durable reuse and the identity spacing check above
    // already returned, so this only affects genuinely new jobs.
    const engineSelection = await this.#engineSelection(
      state,
      seed,
      identity,
      lane,
      shiftLimit,
      anchorTick,
      now,
    );
    const parent =
      engineSelection === null
        ? await this.#selectParent(state, seed, lane, shiftLimit, anchorTick)
        : parentFromEngine(engineSelection.parent);
    if (!parent) return null;

    const job: MiningJob = {
      jobId: ulid(now),
      epoch: epoch.epoch,
      issuedAt: now,
      deadline: now + this.#jobTtlMs,
      anchor: { tick: anchorTick, digest: anchorDigest },
      // GPP/1 `seed` is the bpp9000 identity public key used by the scorer for
      // ant scoring. The epoch mining seed is the artifact's spectrumDigest.
      seed: publicKey,
      parent: {
        tick: parent.tick,
        index: parent.index,
        score: parent.score,
        shift: parent.shift,
        ann: parent.ann,
      },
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
      ...(engineSelection?.walk === undefined ? {} : { walk: engineSelection.walk }),
    };
    assertServableJob(job);

    await this.#miningStore.saveJob(job, identity.userId, epoch);
    // Retire the previous live job for this identity/lane, including jobs
    // issued before a process restart (the in-memory cache is then empty).
    // The superseded job keeps accepting shares for a bounded grace window;
    // cancelling it immediately would turn a valid old-job share into a false
    // stale whenever a miner crosses the successor boundary.
    const previousJobIds = (
      await this.#database
        .select({ id: providerJobIdentities.jobId })
        .from(providerJobIdentities)
        .innerJoin(jobs, eq(jobs.id, providerJobIdentities.jobId))
        .where(
          and(
            eq(providerJobIdentities.identity, seed.identity),
            eq(providerJobIdentities.epoch, job.epoch),
            eq(providerJobIdentities.lane, lane),
            isNull(jobs.cancelledAt),
            isNull(jobs.supersededAt),
          ),
        )
    ).map((row) => row.id);
    if (previousJobIds.length > 0) {
      await this.#database
        .update(jobs)
        .set({
          supersededAt: new Date(now),
          // Never extend a job past its own deadline.
          graceUntil: sql`least(${new Date(now + JOB_GRACE_MS).toISOString()}::timestamptz, ${jobs.deadlineAt})`,
          cancelReason: "replaced",
        })
        .where(
          and(
            inArray(jobs.id, previousJobIds),
            isNull(jobs.cancelledAt),
            isNull(jobs.supersededAt),
          ),
        );
    }
    // One grace slot per identity/lane: an older superseded job still inside
    // its window is expired when another replacement arrives, and counted so
    // the overlap is observable instead of silently accumulating.
    const expiredGrace = await this.#database
      .update(jobs)
      .set({ cancelledAt: new Date(now), cancelReason: "replaced" })
      .where(
        and(
          isNull(jobs.cancelledAt),
          gt(jobs.graceUntil, new Date(now)),
          inArray(
            jobs.id,
            this.#database
              .select({ id: providerJobIdentities.jobId })
              .from(providerJobIdentities)
              .where(
                and(
                  eq(providerJobIdentities.identity, seed.identity),
                  eq(providerJobIdentities.epoch, job.epoch),
                  eq(providerJobIdentities.lane, lane),
                  previousJobIds.length > 0
                    ? notInArray(providerJobIdentities.jobId, previousJobIds)
                    : undefined,
                ),
              ),
          ),
        ),
      )
      .returning({ id: jobs.id });
    if (expiredGrace.length > 0) {
      metrics.incrementCounter(
        "glyph_pool_job_grace_expired_total",
        "Superseded jobs whose grace window was cut short by a later replacement.",
        {},
        expiredGrace.length,
      );
    }
    const mappingColumns = {
      identity: providerJobIdentities.identity,
      lane: providerJobIdentities.lane,
      epoch: providerJobIdentities.epoch,
      anchorTick: providerJobIdentities.anchorTick,
      pooledScore: providerJobIdentities.poolThreshold,
      taskShiftLimit: providerJobIdentities.taskShiftLimit,
      parentTick: providerJobIdentities.parentTick,
      parentIndex: providerJobIdentities.parentIndex,
      parentShift: providerJobIdentities.parentShift,
      allocationPolicy: providerJobIdentities.allocationPolicy,
      parentPolicy: providerJobIdentities.parentPolicy,
    } as const;
    const insertedMapping = await this.#database
      .insert(providerJobIdentities)
      .values({
        lane,
        jobId: job.jobId,
        identity: seed.identity,
        epoch: job.epoch,
        rigId: identity.rigId,
        userId: identity.userId,
        anchorTick: job.anchor.tick,
        poolThreshold: job.thresholds.pool.toString(),
        parentTick: job.parent.tick,
        parentIndex: job.parent.index,
        parentShift: job.parent.shift,
        parentDepth: parent.depth,
        taskShiftLimit: shiftLimit,
        allocationPolicy: this.#allocationForLane(lane),
        parentPolicy: this.#parentPolicy(lane, seed.identity),
        parentAnnSha256: Buffer.from(sha256Hex(job.parent.ann), "hex"),
      })
      .onConflictDoNothing({ target: providerJobIdentities.jobId })
      .returning(mappingColumns);

    // The returning row proves the mapping in the normal path; only a repeated
    // job id needs a read-back, so issuing a job costs one statement here.
    const row =
      insertedMapping[0] ??
      (
        await this.#database
          .select(mappingColumns)
          .from(providerJobIdentities)
          .where(eq(providerJobIdentities.jobId, job.jobId))
          .limit(1)
      )[0];
    if (
      !row ||
      row.identity !== seed.identity ||
      row.lane !== lane ||
      row.epoch !== job.epoch ||
      row.anchorTick !== job.anchor.tick ||
      BigInt(row.pooledScore) !== job.thresholds.pool ||
      row.taskShiftLimit !== shiftLimit ||
      row.parentTick !== job.parent.tick ||
      row.parentIndex !== job.parent.index ||
      row.parentShift !== job.parent.shift ||
      row.allocationPolicy !== this.#allocationForLane(lane) ||
      row.parentPolicy !== this.#parentPolicy(lane, seed.identity)
    ) {
      throw new JobSourceUnavailableError(
        `job ${job.jobId} identity mapping could not be persisted`,
      );
    }

    await this.#recordParentUse(seed, state.context.epoch, parent, now);
    this.#recordIdentityUse(seed.identity, identity.rigId, lane, job.deadline);
    this.#lastJobAt.set(identityKey, now);
    this.#jobCache.set(cacheKey, { job, userId: identity.userId });
    return job;
  }

  /**
   * Ask the engine for the parent of this identity's next job. A failure or an
   * unusable answer falls back to provider selection: engine state must never
   * stop the pool issuing valid work.
   */

  async #engineSelection(
    state: ProviderState,
    seed: PoolAssignmentSeed,
    identity: RigIdentity,
    lane: number,
    shiftLimit: number,
    anchorTick: number,
    now: number,
  ): Promise<EngineJobSelection | null> {
    if (!this.#engine) return null;
    const request: EngineJobRequest = {
      epoch: state.context.epoch,
      identity: seed.identity,
      userId: identity.userId,
      rigId: identity.rigId,
      lane,
      parentPolicy: this.#parentPolicy(lane, seed.identity),
      anchorTick,
      shiftLimit,
      threshold: BigInt(state.context.threshold),
      miningSeed: hexToBytes(state.context.spectrumDigest),
      initialTick: state.context.initialTick ?? null,
      now,
    };
    try {
      return normalizeEngineSelection(await this.#engine.parentFor(request), request);
    } catch {
      return null;
    }
  }

  /**
   * Select the parent for one identity. Root is used only when the identity has
   * no stored nodes yet (bootstrap). When stored nodes exist but none is safe,
   * no job is issued: re-rooting would discard inherited shift and consume the
   * shared epoch budget.
   */
  async #selectParent(
    state: ProviderState,
    seed: PoolAssignmentSeed,
    lane: number,
    shiftLimit: number,
    anchorTick: number,
  ): Promise<SelectedParent | null> {
    const nodes = await this.#treeNodes(state, seed, anchorTick);
    if (nodes === null) return null;
    if (nodes.length === 0) {
      // Root jobs produced zero provider-accepted shares in the last 20
      // minutes while occupying most lanes. Only the operator-pinned identity
      // may bootstrap; all other lanes must lease a known tree identity.
      if (!this.#pinnedIdentities.has(seed.identity) && !this.#allowUnpinnedRoot) return null;
      return {
        tick: ROOT_SENTINEL.tick,
        index: ROOT_SENTINEL.index,
        score: UINT32_MAX,
        shift: 0,
        depth: 0,
        childCount: null,
        anchorTick: null,
        ann: await this.#rootAnnBytes(state, seed),
      };
    }

    const issued = await this.#issuedChildren(seed, state.context.epoch);
    const initialTick = state.context.initialTick ?? 0;
    const providerCap = state.context.maxChildrenPerParent;
    const breadthCap =
      providerCap > 0 ? Math.min(this.#maxParentChildren, providerCap) : this.#maxParentChildren;

    const candidates: TreeCandidate[] = [];
    for (const node of nodes) {
      if (node.selfTick < initialTick || node.selfTick > anchorTick) continue;
      if (node.shift > shiftLimit || node.shift > MAX_SHIFT) continue;
      if (node.depth < 1 || node.depth >= this.#maxDepth) continue;
      if (node.anchorTick > anchorTick || node.anchorTick > node.selfTick) continue;
      const effectiveChildren = Math.max(
        node.childCount,
        issued.get(`${node.selfTick}:${node.selfIndex}`) ?? 0,
      );
      if (effectiveChildren >= breadthCap) continue;
      candidates.push({
        node,
        headroom: node.shift < shiftLimit,
        effectiveChildren,
      });
    }

    const comparator = parentComparator(this.#parentPolicy(lane, seed.identity));
    candidates.sort((left, right) => {
      // Record yield is shift-first, then error. Do not demote a shift-ceiling
      // node just because it has no headroom: that node is usually the record
      // tip, and a lower-error child at the same shift is still a new record.
      const parentOrder = comparator(left.node, right.node);
      if (parentOrder !== 0) return parentOrder;
      // Depth is a diversity tie-break, never a primary ranking key.
      if (left.node.depth !== right.node.depth) return left.node.depth - right.node.depth;
      if (left.node.selfTick !== right.node.selfTick) {
        return right.node.selfTick - left.node.selfTick;
      }
      return right.node.selfIndex - left.node.selfIndex;
    });

    for (const candidate of candidates.slice(0, this.#maxParentAttempts)) {
      const ann = await this.#parentAnnBytes(state, seed, candidate.node, anchorTick);
      if (!ann) continue;
      return {
        tick: candidate.node.selfTick,
        index: candidate.node.selfIndex,
        score: BigInt(candidate.node.score),
        shift: candidate.node.shift,
        depth: candidate.node.depth,
        childCount: candidate.node.childCount,
        anchorTick: candidate.node.anchorTick,
        ann,
      };
    }
    return null;
  }

  /**
   * Incrementally scans the provider tree. The API only pages forward from an
   * opaque keyset cursor, so a bounded candidate cache is warmed to the end and
   * then probed at the tail. No job is issued from an incomplete scan: choosing
   * an old node would silently discard the current frontier.
   */
  async #treeNodes(
    state: ProviderState,
    seed: PoolAssignmentSeed,
    anchorTick: number,
  ): Promise<AntTreeNode[] | null> {
    const key = `${state.context.epoch}:${seed.identity}`;
    let scan = this.#treeScans.get(key);
    if (!scan || scan.epoch !== state.context.epoch || scan.identity !== seed.identity) {
      scan = {
        epoch: state.context.epoch,
        identity: seed.identity,
        cursor: undefined,
        lastPageCursor: undefined,
        atEnd: false,
        observedNodes: false,
        nodes: new Map(),
      };
      this.#treeScans.set(key, scan);
    }

    let cursor = scan.atEnd ? scan.lastPageCursor : scan.cursor;
    let reachedEnd = false;
    const seenCursors = new Set<number>();
    for (let page = 0; page < this.#maxTreePages; page += 1) {
      const response = await this.#client.tree(
        seed.identity,
        cursor === undefined ? undefined : { cursor },
      );
      const tree = dataOf(response, "tree");
      if (
        tree.mode !== "live" ||
        tree.identity !== seed.identity ||
        tree.epoch !== state.context.epoch
      ) {
        throw new JobSourceUnavailableError(
          `provider tree does not match the leased identity/epoch: expected ${seed.identity}/${state.context.epoch}, got ${tree.identity}/${tree.epoch}`,
        );
      }
      if (!Number.isSafeInteger(tree.tick) || tree.tick < anchorTick) {
        throw new JobSourceUnavailableError("provider tree predates the anchor");
      }
      const pageNodes = tree.nodes ?? [];
      if (pageNodes.length > 0) scan.observedNodes = true;
      for (const node of pageNodes) {
        if (!isUsableTreeNode(node)) continue;
        scan.nodes.set(`${node.selfTick}:${node.selfIndex}`, node);
      }
      const next = tree.nextCursor;
      scan.lastPageCursor = cursor;
      if (next === null || next === undefined) {
        reachedEnd = true;
        scan.cursor = undefined;
        break;
      }
      if (!Number.isSafeInteger(next) || next < 0 || seenCursors.has(next)) {
        throw new JobSourceUnavailableError("provider tree cursor is malformed or repeating");
      }
      seenCursors.add(next);
      cursor = next;
    }

    scan.atEnd = reachedEnd;
    if (!reachedEnd) scan.cursor = cursor;
    if (scan.nodes.size > 0) this.#treeKnown.add(seed.identity);
    this.#pruneTreeNodes(scan);
    if (!scan.atEnd) return null;
    // A non-empty tree with no usable node must fail closed, never fall back
    // to the virtual root: that would discard inherited shift.
    if (scan.observedNodes && scan.nodes.size === 0) return null;
    return [...scan.nodes.values()];
  }

  /** Keeps a bounded, shift-diverse candidate set so rescanning stays cheap. */
  #pruneTreeNodes(scan: TreeScanState): void {
    const perShift = new Map<number, AntTreeNode[]>();
    for (const node of scan.nodes.values()) {
      const list = perShift.get(node.shift) ?? [];
      list.push(node);
      perShift.set(node.shift, list);
    }
    scan.nodes.clear();
    for (const list of perShift.values()) {
      list.sort((left, right) => {
        if (left.score !== right.score) return left.score - right.score;
        if (left.selfTick !== right.selfTick) return right.selfTick - left.selfTick;
        return right.selfIndex - left.selfIndex;
      });
      for (const node of list) {
        scan.nodes.set(`${node.selfTick}:${node.selfIndex}`, node);
      }
    }
  }

  async #issuedChildren(seed: PoolAssignmentSeed, epoch: number): Promise<Map<string, number>> {
    const rows = await this.#database
      .select({
        tick: providerParentStates.tick,
        index: providerParentStates.index,
        issuedChildren: providerParentStates.issuedChildren,
      })
      .from(providerParentStates)
      .where(
        and(
          eq(providerParentStates.identity, seed.identity),
          eq(providerParentStates.epoch, epoch),
        ),
      );
    return new Map(rows.map((row) => [`${row.tick}:${row.index}`, row.issuedChildren]));
  }

  async #parentAnnBytes(
    state: ProviderState,
    seed: PoolAssignmentSeed,
    node: AntTreeNode,
    anchorTick: number,
  ): Promise<Uint8Array | null> {
    if (node.selfTick > anchorTick) return null;
    const key = `${state.context.epoch}:${seed.identity}:${node.selfTick}:${node.selfIndex}`;
    const cached = this.#parentAnn.get(key);
    if (cached) return cached;

    let ann: AntParentAnn;
    try {
      ann = await this.#client.parentAnn(node.selfTick, node.selfIndex);
    } catch {
      // A single flaky ANN must not fail every lane's snapshot; skip this
      // candidate and let the next one be tried.
      return null;
    }
    if (ann.status !== "ok") return null;
    if (
      ann.mode !== "live" ||
      ann.epoch !== state.context.epoch ||
      ann.parentTick !== node.selfTick ||
      ann.parentIndex !== node.selfIndex
    ) {
      return null;
    }
    if (ann.annBytes !== ANN_BYTES || typeof ann.annHex !== "string") return null;
    let decoded: Uint8Array;
    try {
      decoded = hexToBytes(ann.annHex);
    } catch {
      return null;
    }
    if (decoded.byteLength !== ANN_BYTES || ann.annHex.length !== ANN_BYTES * 2) return null;
    if (this.#parentAnn.size > 512) this.#parentAnn.clear();
    this.#parentAnn.set(key, decoded);
    return decoded;
  }

  async #recordParentUse(
    seed: PoolAssignmentSeed,
    epoch: number,
    parent: SelectedParent,
    now: number,
  ): Promise<void> {
    const observedAt = new Date(now);
    await this.#database
      .insert(providerParentStates)
      .values({
        identity: seed.identity,
        epoch,
        tick: parent.tick,
        index: parent.index,
        score: parent.score.toString(),
        shift: parent.shift,
        depth: parent.depth,
        childCount: parent.childCount,
        anchorTick: parent.anchorTick,
        annSha256: Buffer.from(sha256Hex(parent.ann), "hex"),
        issuedChildren: 1,
        observedAt,
        updatedAt: observedAt,
      })
      .onConflictDoUpdate({
        target: [
          providerParentStates.identity,
          providerParentStates.epoch,
          providerParentStates.tick,
          providerParentStates.index,
        ],
        set: {
          score: parent.score.toString(),
          shift: parent.shift,
          depth: parent.depth,
          childCount: parent.childCount,
          anchorTick: parent.anchorTick,
          annSha256: Buffer.from(sha256Hex(parent.ann), "hex"),
          issuedChildren: sql`${providerParentStates.issuedChildren} + 1`,
          observedAt,
          updatedAt: observedAt,
        },
      });
  }
}

export function createProviderJobSource(options: ProviderJobSourceOptions): ProviderJobSource {
  return new ProviderJobSource(options);
}
