export type MiningRuntimeMode = "active" | "degraded" | "stopped";

export interface MiningRuntimeStatus {
  mode: MiningRuntimeMode;
  /** Machine-readable reasons for a degraded or stopped mode; never secrets. */
  reasons: string[];
  provider: {
    configured: boolean;
    running: boolean;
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
  provider: { configured: false, running: false },
  scorer: { configured: false, ready: null },
  gateway: { mounted: true },
};

let currentStatus: MiningRuntimeStatus = initialStatus;

function cloneStatus(status: MiningRuntimeStatus): MiningRuntimeStatus {
  return {
    ...status,
    reasons: [...status.reasons],
    provider: { ...status.provider },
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

/** Reset the process-wide registry; used by the server before startup and by tests. */
export function resetMiningRuntimeStatus(): void {
  currentStatus = cloneStatus(initialStatus);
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
