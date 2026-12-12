export type MiningRuntimeMode = "active" | "degraded" | "stopped";

export interface MiningRuntimeProviderFeedStatus {
  state: "starting" | "live" | "degraded" | "stopped";
  events: number;
  reconnects: number;
  resyncs: number;
  lastEventAt: number | null;
  /** Provider error code only; never a message that could carry a URL or token. */
  lastErrorCode: string | null;
}

export interface MiningRuntimeStatus {
  mode: MiningRuntimeMode;
  /** Machine-readable reasons for a degraded or stopped mode; never secrets. */
  reasons: string[];
  provider: {
    configured: boolean;
    running: boolean;
    /** SSE feed state; null when the runtime polls without an event feed. */
    feed: MiningRuntimeProviderFeedStatus | null;
  };
  scorer: {
    configured: boolean;
    /** Last `/readyz` observation; `null` until the first probe. */
    ready: boolean | null;
  };
  gateway: {
    mounted: boolean;
  };
}

const initialStatus: MiningRuntimeStatus = {
  mode: "degraded",
  reasons: ["runtime_not_started"],
  provider: { configured: false, running: false, feed: null },
  scorer: { configured: false, ready: null },
  gateway: { mounted: true },
};

let currentStatus: MiningRuntimeStatus = initialStatus;

function cloneStatus(status: MiningRuntimeStatus): MiningRuntimeStatus {
  return {
    ...status,
    reasons: [...status.reasons],
    provider: {
      ...status.provider,
      feed: status.provider.feed === null ? null : { ...status.provider.feed },
    },
    scorer: { ...status.scorer },
    gateway: { ...status.gateway },
  };
}

export function getMiningRuntimeStatus(): MiningRuntimeStatus {
  return cloneStatus(currentStatus);
}

export interface MiningRuntimeStatusPatch {
  mode?: MiningRuntimeMode;
  reasons?: string[];
  provider?: Partial<MiningRuntimeStatus["provider"]>;
  scorer?: Partial<MiningRuntimeStatus["scorer"]>;
  gateway?: Partial<MiningRuntimeStatus["gateway"]>;
}

export function updateMiningRuntimeStatus(patch: MiningRuntimeStatusPatch): void {
  currentStatus = {
    ...currentStatus,
    ...(patch.mode === undefined ? {} : { mode: patch.mode }),
    ...(patch.reasons === undefined ? {} : { reasons: [...patch.reasons] }),
    ...(patch.provider === undefined
      ? {}
      : { provider: { ...currentStatus.provider, ...patch.provider } }),
    ...(patch.scorer === undefined ? {} : { scorer: { ...currentStatus.scorer, ...patch.scorer } }),
    ...(patch.gateway === undefined
      ? {}
      : { gateway: { ...currentStatus.gateway, ...patch.gateway } }),
  };
}

/**
 * Point-in-time values that only the live runtime objects can answer: the
 * last provider snapshot fetch and the gateway's session counters. Keeping a
 * getter (not a snapshot) avoids a polling timer and never renders stale or
 * invented values.
 */
export interface MiningGatewayObservability {
  sessions: number;
  sharesReceived: number;
  pendingShares: number;
  backpressureEvents: number;
}

export interface MiningShareQueueObservability {
  ready: number;
  processing: number;
  dead: number;
  claimed: number;
  completed: number;
  retried: number;
  deadLettered: number;
  errors: number;
}

export interface MiningObservabilitySnapshot {
  providerStateFetchedAt: number | null;
  gateway: MiningGatewayObservability | null;
  /** Durable share queue and worker counters; null when no worker runs. */
  shareQueue?: MiningShareQueueObservability | null;
}

let observabilitySource: (() => MiningObservabilitySnapshot) | null = null;

export function setMiningObservabilitySource(
  source: (() => MiningObservabilitySnapshot) | null,
): void {
  observabilitySource = source;
}

export function readMiningObservability(): MiningObservabilitySnapshot {
  if (!observabilitySource) {
    return { providerStateFetchedAt: null, gateway: null, shareQueue: null };
  }
  try {
    return observabilitySource();
  } catch {
    return { providerStateFetchedAt: null, gateway: null, shareQueue: null };
  }
}

/** Reset the process-wide registry; used by the server before startup and by tests. */
export function resetMiningRuntimeStatus(): void {
  currentStatus = cloneStatus(initialStatus);
  observabilitySource = null;
}

/** Public projection: component states only, with no reasons or configured URLs. */
export function publicMiningStatus(): Record<string, string> {
  const status = currentStatus;
  return {
    mode: status.mode,
    provider: !status.provider.configured
      ? "disabled"
      : status.provider.running
        ? "running"
        : "stopped",
    scorer: !status.scorer.configured
      ? "disabled"
      : status.scorer.ready === null
        ? "unknown"
        : status.scorer.ready
          ? "ready"
          : "unavailable",
    gateway: status.gateway.mounted ? "mounted" : "unmounted",
  };
}
