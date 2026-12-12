/** Dynamic cohort allocation: finish a small set below target while exploring. */

export interface ScoredIdentity {
  identity: string;
}

export interface ScoreView {
  identity: string;
  bestScore: number | null;
}

export interface CohortPlan {
  /** Identities currently above the target, easiest (highest error) first. */
  cohort: ReadonlySet<string>;
  /** Identities outside the cohort, including unscored ones. */
  explore: ReadonlySet<string>;
}

/**
 * Pick the scored identities closest to the target. An identity already at or
 * below target leaves the cohort, so the next closest candidate takes its slot.
 * Unscored identities are never admitted blind: the explore lanes create their
 * first accepted share.
 */
export function planCohort(scores: readonly ScoreView[], size: number, target: number): CohortPlan {
  if (!Number.isSafeInteger(size) || size < 1) throw new Error("cohort size must be positive");
  const cohort = new Set(
    scores
      .filter((row) => row.bestScore !== null && row.bestScore > target)
      .sort((left, right) => (right.bestScore ?? 0) - (left.bestScore ?? 0))
      .slice(0, size)
      .map((row) => row.identity),
  );
  return {
    cohort,
    explore: new Set(scores.filter((row) => !cohort.has(row.identity)).map((row) => row.identity)),
  };
}

export interface CandidateLike {
  identity: string;
}

/** Cohort order: higher best score first (larger record headroom), then identity. */
export function orderCohortCandidates<T extends CandidateLike>(
  candidates: readonly T[],
  cohort: ReadonlySet<string>,
  scores: ReadonlyMap<string, number>,
): T[] {
  return candidates
    .filter((candidate) => cohort.has(candidate.identity))
    .sort((left, right) => {
      const score =
        (scores.get(right.identity) ?? Number.MAX_SAFE_INTEGER) -
        (scores.get(left.identity) ?? Number.MAX_SAFE_INTEGER);
      if (score !== 0) return score;
      return left.identity.localeCompare(right.identity);
    });
}

/** Explore order: least-used outside the cohort, then identity. */
export function orderExploreCandidates<T extends CandidateLike>(
  candidates: readonly T[],
  cohort: ReadonlySet<string>,
  usage: ReadonlyMap<string, number>,
): T[] {
  return candidates
    .filter((candidate) => !cohort.has(candidate.identity))
    .sort((left, right) => {
      const used = (usage.get(left.identity) ?? 0) - (usage.get(right.identity) ?? 0);
      if (used !== 0) return used;
      return left.identity.localeCompare(right.identity);
    });
}
