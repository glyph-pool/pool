import type { Env } from "../config.ts";
import { env } from "../config.ts";
import type { Db } from "../db/client.ts";
import { EngineDescent } from "../engine/descent.ts";
import { NeuronJobSource } from "../engine/neuron-source.ts";
import {
  type AssignmentLeaseStore,
  createProviderRuntime,
  PostgresAssignmentLeaseStore,
  type ProviderRuntime,
} from "../jobs/index.ts";
import type { ProviderJobReader } from "../jobs/provider-source.ts";
import { type RetentionWorker, startRetentionWorker } from "../maintenance/retention.ts";
import {
  createConfiguredShareQueue,
  createMiningGateway,
  createShareQueueWorker,
  EmptyJobSource,
  type MiningGateway,
  type MiningStore,
  miningStore,
  PostgresTaskArtifactStore,
  type ShareQueue,
  type ShareQueueWorker,
  type TaskArtifactStore,
} from "../mining/index.ts";
import { DEFAULT_SHARE_DEADLINE_GRACE_MS } from "../protocol/constants.ts";
import type { RigIdentity } from "../rigs/index.ts";
import { createHttpShareScorer, ScorerHttpClient } from "../scoring/index.ts";
import { setMiningObservabilitySource, updateMiningRuntimeStatus } from "./status.ts";

function log(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

function logError(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "error", event, ...fields }));
}

export interface MiningRuntimeConfig {
  providerBaseUrl?: string;
  providerApiToken?: string;
  scorerUrl?: string;
  publicApiBaseUrl?: string;
  scorerTimeoutMs: number;
  scorerReadyTimeoutMs: number;
  scorerReadyCacheMs: number;
  uncommittedTimeoutMs: number;
  allowedOrigins: string[];
  shareQueueConcurrency: number;
}

/** The enabled runtime needs all four values; anything missing degrades the gateway. */
export function resolveMiningRuntimeConfig(source: Env): {
  config: MiningRuntimeConfig;
  missing: string[];
} {
  const missing: string[] = [];
  if (!source.PROVIDER_BASE_URL || !source.PROVIDER_API_TOKEN) {
    missing.push("provider_not_configured");
  }
  if (!source.SCORER_URL) {
    missing.push("scorer_not_configured");
  }
  if (!source.PUBLIC_API_BASE_URL) {
    missing.push("public_api_base_url_not_configured");
  }

  return {
    config: {
      ...(source.PROVIDER_BASE_URL ? { providerBaseUrl: source.PROVIDER_BASE_URL } : {}),
      ...(source.PROVIDER_API_TOKEN ? { providerApiToken: source.PROVIDER_API_TOKEN } : {}),
      ...(source.SCORER_URL ? { scorerUrl: source.SCORER_URL } : {}),
      ...(source.PUBLIC_API_BASE_URL ? { publicApiBaseUrl: source.PUBLIC_API_BASE_URL } : {}),
      scorerTimeoutMs: source.SCORER_TIMEOUT_MS,
      scorerReadyTimeoutMs: source.SCORER_READY_TIMEOUT_MS,
      scorerReadyCacheMs: source.SCORER_READY_CACHE_MS,
      uncommittedTimeoutMs: source.MINING_UNCOMMITTED_TIMEOUT_MS,
      shareQueueConcurrency: source.SHARE_QUEUE_CONCURRENCY,
      allowedOrigins: [
        ...new Set([new URL(source.WEB_ORIGIN).origin, new URL(source.BETTER_AUTH_URL).origin]),
      ],
    },
    missing,
  };
}

export interface CachedScorerReadinessOptions {
  baseUrl: string;
  timeoutMs: number;
  cacheMs: number;
  client?: Pick<ScorerHttpClient, "ready">;
  clock?: () => number;
  onObserved?: (ready: boolean) => void;
}

/**
 * `/readyz` gate for the job source. A probe result is reused for `cacheMs` so
 * one snapshot refresh does not probe once per rig, and every failure is a
 * truthful `false` rather than an assumed score.
 */
export function createCachedScorerReadiness(
  options: CachedScorerReadinessOptions,
): () => Promise<boolean> {
  const client =
    options.client ??
    new ScorerHttpClient({
      baseUrl: options.baseUrl,
      timeoutMs: options.timeoutMs,
      maxAttempts: 1,
    });
  const now = options.clock ?? Date.now;
  let observedAt = Number.NEGATIVE_INFINITY;
  let observed: boolean | null = null;
  let inflight: Promise<boolean> | null = null;

  return async () => {
    if (observed !== null && now() - observedAt < options.cacheMs) {
      return observed;
    }
    if (inflight) return await inflight;

    inflight = (async () => {
      try {
        const readiness = await client.ready();
        return readiness.ready;
      } catch {
        return false;
      } finally {
        inflight = null;
      }
    })();
    const ready = await inflight;
    observed = ready;
    observedAt = now();
    options.onObserved?.(ready);
    return ready;
  };
}

export interface MiningRuntimeDependencies {
  artifactStore?: TaskArtifactStore;
  miningStore?: MiningStore;
  leaseStore?: AssignmentLeaseStore;
  database?: Db;
  authenticate?: (token: string) => Promise<RigIdentity | null>;
  clock?: () => number;
  scorerClient?: Pick<ScorerHttpClient, "ready">;
  /** Durable share queue; defaults to the `REDIS_URL` connection. */
  shareQueue?: ShareQueue;
  /** Start the hourly retention/ANN sweep; default true. */
  retention?: boolean;
}

export interface MiningRuntimeOptions {
  env?: Env;
  dependencies?: MiningRuntimeDependencies;
}

export interface MiningRuntime {
  gateway: MiningGateway;
  provider: ProviderRuntime | null;
  scorerReady: () => Promise<boolean>;
  start(): void;
  stop(): void;
}

export function createMiningRuntime(options: MiningRuntimeOptions = {}): MiningRuntime {
  const sourceEnv = options.env ?? env;
  const dependencies = options.dependencies ?? {};
  const { config, missing } = resolveMiningRuntimeConfig(sourceEnv);
  const store = dependencies.miningStore ?? miningStore;
  const artifactStore = dependencies.artifactStore ?? new PostgresTaskArtifactStore();
  const clock = dependencies.clock ?? Date.now;
  // No durable queue means no honest way to accept a share; the runtime stays
  // degraded rather than growing an in-process, lossy backlog.
  const shareQueue =
    missing.length === 0
      ? (dependencies.shareQueue ?? createConfiguredShareQueue(sourceEnv.REDIS_URL))
      : null;
  const queueMissing =
    missing.length === 0 && shareQueue === null ? ["share_queue_not_configured"] : [];
  const degradedReasons = [...missing, ...queueMissing];
  const enabled = missing.length === 0 && shareQueue !== null;
  let retention: RetentionWorker | null = null;
  let shareQueueWorker: ShareQueueWorker | null = null;

  const startRetention = (): void => {
    if (dependencies.retention === false || retention !== null) return;
    retention = startRetentionWorker(
      dependencies.database ? { database: dependencies.database } : {},
    );
  };
  const stopRetention = (): void => {
    retention?.stop();
    retention = null;
  };

  updateMiningRuntimeStatus({
    mode: "degraded",
    reasons: enabled ? ["runtime_not_started"] : degradedReasons,
    provider: {
      configured: Boolean(config.providerBaseUrl && config.providerApiToken),
      running: false,
    },
    scorer: { configured: Boolean(config.scorerUrl), ready: null },
    gateway: { mounted: true },
  });

  if (!enabled) {
    log("mining_runtime_degraded", { reasons: degradedReasons });
    const gateway = createMiningGateway({
      jobSource: new EmptyJobSource(),
      shareQueue: null,
      store,
      allowedOrigins: config.allowedOrigins,
      now: clock,
      ...(dependencies.authenticate ? { authenticate: dependencies.authenticate } : {}),
    });
    setMiningObservabilitySource(() => ({
      providerStateFetchedAt: null,
      gateway: gateway.stats(),
      shareQueue: null,
    }));
    return {
      gateway,
      provider: null,
      scorerReady: async () => false,
      start: () => {
        startRetention();
        log("mining_runtime_degraded", {
          reasons: degradedReasons,
          phase: "start_skipped",
        });
      },
      stop: () => {
        stopRetention();
        gateway.closeAll();
        updateMiningRuntimeStatus({
          mode: "stopped",
          reasons: [...degradedReasons, "runtime_stopped"],
          provider: { running: false },
        });
      },
    };
  }

  const providerBaseUrl = config.providerBaseUrl as string;
  const providerApiToken = config.providerApiToken as string;
  const scorerUrl = config.scorerUrl as string;
  const publicApiBaseUrl = config.publicApiBaseUrl as string;
  let stopped = false;

  const scorerReady = createCachedScorerReadiness({
    baseUrl: scorerUrl,
    timeoutMs: config.scorerReadyTimeoutMs,
    cacheMs: config.scorerReadyCacheMs,
    clock,
    ...(dependencies.scorerClient ? { client: dependencies.scorerClient } : {}),
    onObserved: (ready) => {
      if (stopped) return;
      updateMiningRuntimeStatus({
        mode: ready ? "active" : "degraded",
        reasons: ready ? [] : ["scorer_not_ready"],
        scorer: { ready },
      });
      if (!ready) {
        log("mining_scorer_unavailable", { ready: false });
      }
    },
  });

  // Shape/probe/craft operations are longer than a share score; use a
  // dedicated client so a slow cone probe never delays the share verifier.
  const engineScorer = new ScorerHttpClient({
    baseUrl: scorerUrl,
    timeoutMs: Math.max(config.scorerTimeoutMs, 30_000),
    maxAttempts: 1,
  });

  const policyName = process.env.GLYPH_POLICY_ALLOCATION;
  const allocationPolicy =
    policyName === "coverage" || policyName === "focus" || policyName === "cohort"
      ? policyName
      : "greedy";
  const parentAbSplit = process.env.GLYPH_POLICY_AB === "split";
  const allocationAbSplit = process.env.GLYPH_POLICY_ALLOCATION_AB === "split";
  const focusJobs = Number(process.env.GLYPH_POLICY_FOCUS_JOBS ?? "20");
  const cohortSize = Number(process.env.GLYPH_POLICY_COHORT_SIZE ?? "20");
  const cohortSharePercent = Number(process.env.GLYPH_POLICY_COHORT_SHARE ?? "70");
  const targetScore = Number(process.env.GLYPH_POLICY_TARGET_SCORE ?? "3800");
  const workerLanes = Number(process.env.GLYPH_POLICY_WORKER_LANES ?? "7");
  const maxParentChildren = Number(process.env.GLYPH_MAX_PARENT_CHILDREN ?? "1");
  const maxParentAttempts = Number(process.env.GLYPH_MAX_PARENT_ATTEMPTS ?? "3");
  const pinnedIdentities = (process.env.GLYPH_POLICY_PINNED_IDENTITIES ?? "")
    .split(",")
    .map((identity) => identity.trim())
    .filter((identity) => identity.length === 60);
  const provider = createProviderRuntime({
    providerBaseUrl,
    providerApiToken,
    publicApiBaseUrl,
    artifactStore,
    miningStore: store,
    leaseStore: dependencies.leaseStore ?? new PostgresAssignmentLeaseStore(dependencies.database),
    ...(dependencies.database ? { database: dependencies.database } : {}),
    clock,
    scorerReady,
    allocationPolicy,
    allocationAbSplit,
    focusJobs,
    cohortSize,
    cohortSharePercent,
    targetScore,
    workerLanes,
    pinnedIdentities,
    allowUnpinnedRoot: process.env.GLYPH_ALLOW_UNPINNED_ROOT === "1",
    parentAbSplit,
    parentPolicy: {
      ...(Number.isSafeInteger(maxParentChildren) && maxParentChildren > 0
        ? { maxParentChildren }
        : {}),
      ...(Number.isSafeInteger(maxParentAttempts) && maxParentAttempts > 0
        ? { maxParentAttempts }
        : {}),
    },
    ...(process.env.GLYPH_ENGINE_NEURON_PARENTS === "1"
      ? {
          engine: (client: ProviderJobReader) =>
            new NeuronJobSource({ client, scorer: engineScorer }),
        }
      : {}),
    uncommittedTimeoutMs: config.uncommittedTimeoutMs,
    onSubmissionError: ({ shareId, message }) => {
      logError("provider_submission_failed", { shareId, message });
    },
    onEventFeedStatus: (feed) => {
      if (stopped) return;
      updateMiningRuntimeStatus({
        provider: {
          feed: {
            state: feed.state,
            events: feed.events,
            reconnects: feed.reconnects,
            resyncs: feed.resyncs,
            lastEventAt: feed.lastEventAt,
            lastErrorCode: feed.lastErrorCode,
          },
        },
      });
    },
  });

  const queue = shareQueue as ShareQueue;
  const shareScorer = createHttpShareScorer({
    baseUrl: scorerUrl,
    artifacts: artifactStore,
    timeoutMs: config.scorerTimeoutMs,
    deadlineMs: Math.min(30_000, Math.max(15_000, config.scorerTimeoutMs)),
  });
  const gateway = createMiningGateway({
    jobSource: provider.jobSource,
    maxShareQueueDepth: Number(process.env.SHARE_QUEUE_MAX_DEPTH ?? "2000"),
    shareQueue: queue,
    store,
    allowedOrigins: config.allowedOrigins,
    now: clock,
    ...(dependencies.authenticate ? { authenticate: dependencies.authenticate } : {}),
  });
  shareQueueWorker = createShareQueueWorker({
    queue,
    store,
    scorer: shareScorer,
    sink: gateway,
    concurrency: config.shareQueueConcurrency,
    shareDeadlineGraceMs: DEFAULT_SHARE_DEADLINE_GRACE_MS,
    now: clock,
    log,
    logError,
  });

  const descent =
    process.env.GLYPH_ENGINE_DESCENT === "1"
      ? new EngineDescent({
          client: provider.client,
          scorer: engineScorer,
          maxIdentities: Number(process.env.GLYPH_ENGINE_DESCENT_IDENTITIES ?? "8"),
          concurrency: Number(process.env.GLYPH_ENGINE_DESCENT_CONCURRENCY ?? "4"),
          intervalMs: Number(process.env.GLYPH_ENGINE_DESCENT_INTERVAL_MS ?? "60000"),
          log: (event, fields) => log(event, fields),
        })
      : null;

  // SSE phase/anchor changes push the refreshed snapshot to live sessions at
  // once instead of waiting for the next refresh timer. The feed keeps at most
  // a handful of subscribers and awaits each, so a slow push is backpressure.
  provider.events?.subscribe(() => gateway.refreshSessions());
  setMiningObservabilitySource(() => ({
    providerStateFetchedAt: provider.jobSource.lastFetchedAt(),
    gateway: gateway.stats(),
    shareQueue: shareQueueWorker?.stats() ?? null,
  }));

  return {
    gateway,
    provider,
    scorerReady,
    start: () => {
      stopped = false;
      startRetention();
      shareQueueWorker?.start();
      provider.start();
      descent?.start();
      // Establish the public scorer state at boot instead of waiting for the
      // first job-issue probe; jobs still re-check the cached readiness gate.
      void scorerReady();
      updateMiningRuntimeStatus({
        mode: "active",
        reasons: [],
        provider: { configured: true, running: true },
        scorer: { configured: true },
      });
      // GPP/1 §12 forbids provider hostnames in logs; report only that the
      // server-side provider client is configured.
      log("mining_runtime_active", { publicApiBaseUrl, providerConfigured: true });
    },
    stop: () => {
      stopped = true;
      stopRetention();
      shareQueueWorker?.stop();
      const feed = provider.events?.status();
      provider.stop();
      descent?.stop();
      gateway.closeAll();
      void queue.close();
      setMiningObservabilitySource(null);
      updateMiningRuntimeStatus({
        mode: "stopped",
        reasons: ["runtime_stopped"],
        provider: {
          running: false,
          feed: feed
            ? {
                state: "stopped",
                events: feed.events,
                reconnects: feed.reconnects,
                resyncs: feed.resyncs,
                lastEventAt: feed.lastEventAt,
                lastErrorCode: feed.lastErrorCode,
              }
            : null,
        },
      });
    },
  };
}
