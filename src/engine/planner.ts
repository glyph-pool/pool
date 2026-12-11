/**
 * Planning primitives, ported from the pool-engine prototype.
 *
 * A plan is a sequence of designs from a start node. The generic
 * GreedyPlanner is the prototype's fallback; Qubic's readout planner plugs in
 * through the same Planner interface using exact scorer probes.
 */
export interface Design {
  kind: string;
  moves: unknown[];
  predictedError?: number | null;
  note?: string;
}

export interface Plan {
  startNode: string;
  steps: Design[];
  predicted: number[];
}

export function planFinal(plan: Plan): number | null {
  return plan.predicted.length > 0 ? plan.predicted[plan.predicted.length - 1]! : null;
}

export function planIsStashed(plan: Plan, bestError: number, minGain: number): boolean {
  const final = planFinal(plan);
  return final !== null && final <= bestError - minGain;
}

export interface PlannerProblem<P> {
  error(payload: P): number;
  candidateDesigns(payload: P, limit: number): Design[];
  apply(payload: P, design: Design): P;
}

export interface Planner<P> {
  plan(startNode: string, payload: P, budgetMs: number): Plan;
}

export interface GreedyPlannerOptions {
  beam: number;
  width: number;
  depth: number;
}

export const DEFAULT_GREEDY: GreedyPlannerOptions = { beam: 1, width: 8, depth: 10 };

export class PlannerUnsupported extends Error {}

interface Beam<P> {
  error: number;
  payload: P;
  steps: Design[];
  predicted: number[];
}

export class GreedyPlanner<P> implements Planner<P> {
  readonly #problem: PlannerProblem<P>;
  readonly #options: GreedyPlannerOptions;
  readonly #clock: () => number;

  constructor(
    problem: PlannerProblem<P>,
    options: Partial<GreedyPlannerOptions> = {},
    clock: () => number = Date.now,
  ) {
    this.#problem = problem;
    this.#options = { ...DEFAULT_GREEDY, ...options };
    this.#clock = clock;
  }

  plan(startNode: string, payload: P, budgetMs: number): Plan {
    const end = this.#clock() + budgetMs;
    let beams: Beam<P>[] = [
      { error: this.#problem.error(payload), payload, steps: [], predicted: [] },
    ];
    let best = beams[0]!;
    for (let depth = 0; depth < this.#options.depth; depth += 1) {
      const next: Beam<P>[] = [];
      for (const beam of beams) {
        for (const design of this.#problem.candidateDesigns(beam.payload, this.#options.width)) {
          let candidate: P;
          try {
            candidate = this.#problem.apply(beam.payload, design);
          } catch (error) {
            if (error instanceof PlannerUnsupported) {
              return { startNode, steps: [], predicted: [] };
            }
            throw error;
          }
          const error = this.#problem.error(candidate);
          if (error < beam.error) {
            next.push({
              error,
              payload: candidate,
              steps: [...beam.steps, design],
              predicted: [...beam.predicted, error],
            });
          }
        }
        if (this.#clock() > end) break;
      }
      if (next.length === 0) break;
      next.sort((a, b) => a.error - b.error);
      beams = next.slice(0, this.#options.beam);
      const leader = beams[0];
      if (leader && leader.error < best.error) best = leader;
      if (this.#clock() > end) break;
    }
    return { startNode, steps: best.steps, predicted: best.predicted };
  }
}
