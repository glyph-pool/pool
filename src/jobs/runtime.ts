import type { Db } from "../db/client.ts";
import type { EngineJobSource } from "../engine/job-source.ts";
import type { TaskArtifactStore } from "../mining/artifacts.ts";
import type { MiningStore } from "../mining/store.ts";
import {
  createProviderClient,
  type ProviderClient,
  type ProviderClientOptions,
} from "../provider/index.ts";
import { type AssignmentLeaseStore, PostgresAssignmentLeaseStore } from "./leases.ts";
import type { AllocationPolicy } from "./policy.ts";
import {
  createProviderEventFeed,
  PostgresProviderEventCursorStore,
  type ProviderEventCursorStore,
  type ProviderEventFeed,
  type ProviderEventFeedStatus,
} from "./provider-events.ts";
import { instrumentProviderClient } from "./provider-metrics.ts";
import {
  createProviderJobSource,
  type ProviderJobReader,
  type ProviderJobSource,
  type ProviderJobSourceOptions,
  type ProviderParentPolicy,
} from "./provider-source.ts";
import {
  type ProviderSubmissionClient,
  ProviderSubmissionWorker,
  type ProviderSubmissionWorkerOptions,
} from "./submission-worker.ts";

export interface ProviderRuntimeOptions {
  providerBaseUrl: string;
  providerApiToken: string;
  /** Optional client tuning; base URL and token always come from this object. */
  providerClientOptions?: Omit<ProviderClientOptions, "baseUrl" | "token">;
  /** Public origin miners use for `/v1/tasks/:sha256`; never the provider host. */
  publicApiBaseUrl: string;
  artifactStore: TaskArtifactStore;
  miningStore?: Pick<MiningStore, "saveJob">;
  leaseStore?: AssignmentLeaseStore;
  database?: Db;
  clock?: () => number;
  refreshIntervalMs?: number;
  staleGraceMs?: number;
  jobTtlMs?: number;
  leaseTtlMs?: number;
  algorithmVersion?: string;
  scorerReady?: () => Promise<boolean>;
  parentPolicy?: ProviderParentPolicy;
  allocationPolicy?: AllocationPolicy;
  allocationAbSplit?: boolean;
  focusJobs?: number;
  cohortSize?: number;
  cohortSharePercent?: number;
  targetScore?: number;
  workerLanes?: number;
  parentAbSplit?: boolean;
  pinnedIdentities?: readonly string[];
  allowUnpinnedRoot?: boolean;
  /** Engine parent selector, or a factory that receives the provider client. */
  engine?: EngineJobSource | ((client: ProviderJobReader) => EngineJobSource);
  submissionIntervalMs?: number;
  submissionBatchSize?: number;
  /** Accepted-without-onchain reconciliation window; 0 sweeps forever. */
  uncommittedTimeoutMs?: number;
  onSubmissionError?: (event: { shareId: string; message: string }) => void;
  /** Disable the SSE feed for tests or deployments that must poll only. */
  sseEnabled?: boolean;
  /** Durable cursor store; defaults to Postgres. */
  eventCursorStore?: ProviderEventCursorStore;
  onEventFeedStatus?: (status: ProviderEventFeedStatus) => void;
}

export interface ProviderRuntime {
  client: ProviderClient;
  jobSource: ProviderJobSource;
  submissionWorker: ProviderSubmissionWorker;
  /** Null only when SSE is disabled. */
  events: ProviderEventFeed | null;
  start(): void;
  stop(): void;
}

/**
 * Wire the provider-backed job source and submission worker.
 *
 * The parent owns process wiring and configuration: this function builds the
 * instrumented provider client from explicit values, persists artifacts/jobs/
 * leases in Postgres, and starts the submission loop and the SSE feed. It never
 * contacts a node and never submits a share that the scorer did not accept.
 */
export function createProviderRuntime(options: ProviderRuntimeOptions): ProviderRuntime {
  const client = instrumentProviderClient(
    createProviderClient({
      ...(options.providerClientOptions ?? {}),
      baseUrl: options.providerBaseUrl,
      token: options.providerApiToken,
    }),
  );
  const jobSourceOptions: ProviderJobSourceOptions = {
    client,
    artifactStore: options.artifactStore,
    publicApiBaseUrl: options.publicApiBaseUrl,
    ...(options.miningStore ? { miningStore: options.miningStore } : {}),
    ...(options.leaseStore ? { leaseStore: options.leaseStore } : {}),
    ...(options.database ? { database: options.database } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.refreshIntervalMs !== undefined
      ? { refreshIntervalMs: options.refreshIntervalMs }
      : {}),
    ...(options.staleGraceMs !== undefined ? { staleGraceMs: options.staleGraceMs } : {}),
    ...(options.jobTtlMs !== undefined ? { jobTtlMs: options.jobTtlMs } : {}),
    ...(options.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
    ...(options.algorithmVersion !== undefined
      ? { algorithmVersion: options.algorithmVersion }
      : {}),
    ...(options.scorerReady ? { scorerReady: options.scorerReady } : {}),
    ...(options.parentPolicy ? { parentPolicy: options.parentPolicy } : {}),
    ...(options.allocationPolicy ? { allocationPolicy: options.allocationPolicy } : {}),
    ...(options.allocationAbSplit !== undefined
      ? { allocationAbSplit: options.allocationAbSplit }
      : {}),
    ...(options.focusJobs !== undefined ? { focusJobs: options.focusJobs } : {}),
    ...(options.cohortSize !== undefined ? { cohortSize: options.cohortSize } : {}),
    ...(options.cohortSharePercent !== undefined
      ? { cohortSharePercent: options.cohortSharePercent }
      : {}),
    ...(options.targetScore !== undefined ? { targetScore: options.targetScore } : {}),
    ...(options.workerLanes !== undefined ? { workerLanes: options.workerLanes } : {}),
    ...(options.parentAbSplit !== undefined ? { parentAbSplit: options.parentAbSplit } : {}),
    ...(options.pinnedIdentities !== undefined
      ? { pinnedIdentities: options.pinnedIdentities }
      : {}),
    ...(options.allowUnpinnedRoot !== undefined
      ? { allowUnpinnedRoot: options.allowUnpinnedRoot }
      : {}),
    ...(options.engine
      ? {
          engine: typeof options.engine === "function" ? options.engine(client) : options.engine,
        }
      : {}),
  };
  const jobSource = createProviderJobSource(jobSourceOptions);

  const submissionOptions: ProviderSubmissionWorkerOptions = {
    client,
    ...(options.database ? { database: options.database } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.submissionBatchSize !== undefined
      ? { batchSize: options.submissionBatchSize }
      : {}),
    ...(options.uncommittedTimeoutMs !== undefined
      ? { uncommittedTimeoutMs: options.uncommittedTimeoutMs }
      : {}),
    ...(options.onSubmissionError ? { onError: options.onSubmissionError } : {}),
  };
  const submissionWorker = new ProviderSubmissionWorker(submissionOptions);

  const events =
    options.sseEnabled === false
      ? null
      : createProviderEventFeed({
          client,
          cursorStore:
            options.eventCursorStore ??
            new PostgresProviderEventCursorStore(
              options.database ? { database: options.database } : {},
            ),
          ...(options.clock ? { clock: options.clock } : {}),
          ...(options.onEventFeedStatus ? { onStatus: options.onEventFeedStatus } : {}),
        });
  events?.subscribe((event) => {
    if (event.type === "phase" || event.type === "anchor" || event.type === "resync") {
      jobSource.requestRefresh();
    }
  });
  return {
    client,
    jobSource,
    submissionWorker,
    events,
    start: () => {
      events?.start();
      submissionWorker.start(options.submissionIntervalMs ?? 1_000);
    },
    stop: () => {
      void events?.stop();
      submissionWorker.stop();
    },
  };
}

/**
 * Start the provider runtime. The job source is returned for the GPP gateway;
 * the submission worker runs until `stop()`.
 */
export function startProviderRuntime(options: ProviderRuntimeOptions): ProviderRuntime {
  const runtime = createProviderRuntime(options);
  runtime.start();
  return runtime;
}

export type { ProviderClient, ProviderJobReader, ProviderSubmissionClient };
export { PostgresAssignmentLeaseStore };
