/**
 * GPU/rig allocator, ported from the pool-engine prototype.
 *
 * The allocator never moves a worker unless the move buys a lane something:
 * every identity gets a floor, spare workers follow priority × weight, every
 * line gets one worker, and the remainder goes to the line with the best tip.
 */
import type { EngineIdentity, EngineLine, EngineWorker } from "./types.ts";

export interface AllocatorOptions {
  rootLineMax: number;
}

export const DEFAULT_ALLOCATOR: AllocatorOptions = { rootLineMax: 2 };

function tipKey(line: EngineLine): number {
  return line.tipError === null ? Number.POSITIVE_INFINITY : line.tipError;
}

/** Desired worker count per lane id. */
export function laneTargets(
  workerCount: number,
  identities: EngineIdentity[],
  options: AllocatorOptions = DEFAULT_ALLOCATOR,
): Record<string, number> {
  if (workerCount <= 0) return {};
  const active = identities
    .filter((identity) => identity.lines.length > 0)
    .sort((a, b) => b.priority - a.priority || b.weight - a.weight);
  const per = new Map<string, number>();
  for (const identity of active) per.set(identity.name, 0);
  for (const identity of active.slice(0, workerCount)) per.set(identity.name, 1);

  const spare = workerCount - [...per.values()].reduce((sum, value) => sum + value, 0);
  const totalWeight = active
    .filter((identity) => (per.get(identity.name) ?? 0) > 0)
    .reduce((sum, identity) => sum + identity.weight, 0) || 1;
  for (const identity of active) {
    if ((per.get(identity.name) ?? 0) > 0) {
      per.set(identity.name, (per.get(identity.name) ?? 0) + Math.floor((spare * identity.weight) / totalWeight));
    }
  }
  let left = workerCount - [...per.values()].reduce((sum, value) => sum + value, 0);
  for (const identity of active) {
    if (left <= 0) break;
    if ((per.get(identity.name) ?? 0) > 0) {
      per.set(identity.name, (per.get(identity.name) ?? 0) + 1);
      left -= 1;
    }
  }

  const targets: Record<string, number> = {};
  for (const identity of active) {
    let remaining = per.get(identity.name) ?? 0;
    if (remaining <= 0) continue;
    const lines = [...identity.lines].sort((a, b) => tipKey(a) - tipKey(b));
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
  for (const worker of workers) {
    const lane = worker.lane;
    const list = have.get(lane) ?? [];
    list.push(worker.id);
    have.set(lane, list);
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
    const current = workers.find((candidate) => candidate.id === worker)?.lane;
    if (current !== "idle") moves[worker] = "idle";
  }
  return moves;
}
