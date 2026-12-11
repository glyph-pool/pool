/** Job-selection policy shared by the provider source and the engine. */

export type AllocationPolicy = "greedy" | "coverage" | "focus" | "cohort" | "explore";
export type ParentPolicy = "best" | "easy";

export interface IdentityCandidate {
  identity: string;
  priority?: number;
  effectiveBcScore?: number;
  qualified?: boolean;
}

export function parentPolicyForIdentity(identity: string, split: boolean): ParentPolicy {
  if (!split) return "best";
  // Stable identity-level randomization: lanes and rigs are interchangeable,
  // while an identity keeps one policy for the whole experiment.
  let hash = 0x811c9dc5;
  for (let index = 0; index < identity.length; index += 1) {
    hash ^= identity.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 2 === 0 ? "best" : "easy";
}

/** Current consensus order: qualified, then higher BC, then lower priority. */
export function compareIdentityGreedy(left: IdentityCandidate, right: IdentityCandidate): number {
  if (left.qualified !== right.qualified) return left.qualified ? -1 : 1;
  const score = (right.effectiveBcScore ?? 0) - (left.effectiveBcScore ?? 0);
  if (score !== 0) return score;
  const priority = (left.priority ?? 0) - (right.priority ?? 0);
  if (priority !== 0) return priority;
  return left.identity.localeCompare(right.identity);
}

/**
 * Coverage order: least-used identities first, with the consensus order as a
 * tie-break. This prevents the high-BC head of the assignment list from
 * monopolizing every lane.
 */
export function orderIdentityCandidates<T extends IdentityCandidate>(
  candidates: readonly T[],
  policy: AllocationPolicy,
  usage: ReadonlyMap<string, number>,
): T[] {
  if (policy === "greedy") return [...candidates].sort(compareIdentityGreedy);
  const direction = policy === "focus" ? -1 : 1;
  return [...candidates].sort((left, right) => {
    const used = ((usage.get(left.identity) ?? 0) - (usage.get(right.identity) ?? 0)) * direction;
    if (used !== 0) return used;
    return compareIdentityGreedy(left, right);
  });
}

/** Rank nodes for a parent choice. Higher shift always wins; ties differ. */
export function compareParentBest(
  left: { score: number; shift: number },
  right: { score: number; shift: number },
): number {
  if (left.shift !== right.shift) return right.shift - left.shift;
  return left.score - right.score;
}

/** Higher score first, then higher shift: a parent closer to the threshold. */
export function compareParentEasy(
  left: { score: number; shift: number },
  right: { score: number; shift: number },
): number {
  if (left.score !== right.score) return right.score - left.score;
  return right.shift - left.shift;
}

export function parentComparator(policy: ParentPolicy) {
  return policy === "easy" ? compareParentEasy : compareParentBest;
}
