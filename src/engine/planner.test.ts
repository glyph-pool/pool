import { describe, expect, it } from "vitest";
import { GreedyPlanner, type Design } from "./planner.ts";

type Net = { value: number };

const problem = {
  error: (net: Net) => net.value,
  candidateDesigns: (_net: Net, limit: number): Design[] =>
    Array.from({ length: limit }, (_, index) => ({
      kind: "decrement",
      moves: [index + 1],
      predictedError: null,
    })),
  apply: (net: Net, design: Design): Net => ({ value: net.value - Number(design.moves[0]) }),
};

describe("greedy planner", () => {
  it("returns an empty plan when no design improves the start", () => {
    const planner = new GreedyPlanner(
      { ...problem, candidateDesigns: () => [] },
      {},
      () => 0,
    );
    expect(planner.plan("n", { value: 10 }, 1000)).toEqual({ startNode: "n", steps: [], predicted: [] });
  });

  it("chains improving designs and records each predicted error", () => {
    const planner = new GreedyPlanner(problem, { beam: 2, width: 2, depth: 3 }, () => 0);
    const plan = planner.plan("n", { value: 10 }, 1000);
    expect(plan.steps.length).toBeGreaterThan(0);
    expect(plan.predicted.at(-1)).toBeLessThan(10);
    expect(plan.predicted.length).toBe(plan.steps.length);
  });
});
