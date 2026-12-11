/**
 * GPU/rig allocator, ported from the pool-engine prototype.
 *
 * The allocator never moves a worker unless the move buys a lane something:
 * every active identity gets a floor, spare workers follow `priority` then
 * weight × doctor boost, every line gets one worker, and the remainder goes to
 * the line with the best tip. A worker is assigned to exactly one logical line
 * at a time; lanes are the line ids, not separate rig sessions.
 *
 * Identity priority comes from the live policy view (`EnginePolicy.priority`),
 * never from a precomputed field, so a ranking policy can raise an identity
 * that is close to the seat cutoff.
 */
import type { EngineIdentity, EnginePolicy, EngineWorker } from "./types.ts";

export interface AllocatorOptions {
  /** Workers allowed on a single root line (the first worker is always given). */
  rootLineMax: number;
  /** Doctor weight boost for an identity; defaults to 1 (no boost). */
  boost?(identity: string): number;
}

export const DEFAULT_ALLOCATOR: AllocatorOptions = { rootLineMax: 2 };

export interface AllocatorDecision {
  /** Desired worker count per line id. */
  targets: Record<string, number>;
  /** Worker id -> target line id; empty means no move. */
  moves: Record<string, string>;
}

/** Desired worker count per lane id. */
export function laneTargets(
  workerCount: number,
  identities: EngineIdentity[],
  policy: EnginePolicy,
  options: AllocatorOptions = DEFAULT_ALLOCATOR,
): Record<string, number> {
  if (workerCount <= 0) return {};
  const active = identities
    .filter((identity) => identity.lines.length > 0)
    .map((identity) => ({
      identity,
      priority: policy.priority(identity.view),
      weight: identity.weight * (options.boost?.(identity.name) ?? 1),
    }))
    .sort((a, b) => b.priority - a.priority || b.weight - a.weight);

  const per = new Map<string, number>();
  for (const { identity } of active) per.set(identity.name, 0);
  for (const { identity } of active.slice(0, workerCount)) per.set(identity.name, 1);

  const spare = workerCount - [...per.values()].reduce((sum, value) => sum + value, 0);
  const totalWeight =
    active.reduce(
      (sum, entry) => sum + ((per.get(entry.identity.name) ?? 0) > 0 ? entry.weight : 0),
      0,
    ) || 1;
  for (const { identity, weight } of active) {
    if ((per.get(identity.name) ?? 0) > 0) {
      per.set(
        identity.name,
        (per.get(identity.name) ?? 0) + Math.floor((spare * weight) / totalWeight),
      );
    }
  }
  let left = workerCount - [...per.values()].reduce((sum, value) => sum + value, 0);
  for (const { identity } of active) {
    if (left <= 0) break;
    if ((per.get(identity.name) ?? 0) > 0) {
      per.set(identity.name, (per.get(identity.name) ?? 0) + 1);
      left -= 1;
    }
  }

  const targets: Record<string, number> = {};
  for (const { identity } of active) {
    let remaining = per.get(identity.name) ?? 0;
    if (remaining <= 0) continue;
    const lines = [...identity.lines].sort(
      (a, b) =>
        (a.tipError === null ? Number.POSITIVE_INFINITY : a.tipError) -
        (b.tipError === null ? Number.POSITIVE_INFINITY : b.tipError),
    );
    for (const line of lines) {
      if (remaining <= 0) break;
      targets[line.id] = 1;
      remaining -= 1;
    }
    for (const line of lines) {
      if (remaining <= 0) break;
      const current = targets[line.id] ?? 0;
      const room = line.kind === "root" ? Math.max(0, options.rootLineMax - current) : remaining;
      const add = Math.min(remaining, room);
      targets[line.id] = current + add;
      remaining -= add;
    }
  }
  return targets;
}

/** Worker moves needed to reach `targets`; an empty map means no move. */
export function planMoves(
  workers: EngineWorker[],
  targets: Record<string, number>,
): Record<string, string> {
  const have = new Map<string, string[]>();
  const laneOf = new Map<string, string>();
  for (const worker of workers) {
    laneOf.set(worker.id, worker.lane);
    const list = have.get(worker.lane) ?? [];
    list.push(worker.id);
    have.set(worker.lane, list);
  }
  const spare: string[] = [];
  for (const [lane, ids] of have) {
    const keep = targets[lane] ?? 0;
    spare.push(...ids.sort().slice(keep));
  }
  const moves: Record<string, string> = {};
  for (const [lane, count] of Object.entries(targets)) {
    const current = have.get(lane)?.length ?? 0;
    for (let index = current; index < count; index += 1) {
      const worker = spare.shift();
      if (worker === undefined) break;
      moves[worker] = lane;
    }
  }
  for (const worker of spare) {
    if (laneOf.get(worker) !== "idle") moves[worker] = "idle";
  }
  return moves;
}

/** One allocation pass: desired line targets and the moves that reach them. */
export function allocate(
  workers: EngineWorker[],
  identities: EngineIdentity[],
  policy: EnginePolicy,
  options: AllocatorOptions = DEFAULT_ALLOCATOR,
): AllocatorDecision {
  const targets = laneTargets(workers.length, identities, policy, options);
  return { targets, moves: planMoves(workers, targets) };
}
