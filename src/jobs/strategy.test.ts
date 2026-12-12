import { describe, expect, it } from "vitest";
import { orderCohortCandidates, orderExploreCandidates, planCohort } from "./strategy.ts";

describe("dynamic cohort strategy", () => {
  it("replaces finished identities with the next easiest score", () => {
    const scores = [
      { identity: "A", bestScore: 3900 },
      { identity: "B", bestScore: 3800 },
      { identity: "C", bestScore: 4000 },
      { identity: "D", bestScore: null },
      { identity: "E", bestScore: 3700 },
    ];
    const plan = planCohort(scores, 2, 3800);
    expect([...plan.cohort]).toEqual(["C", "A"]);
    expect(plan.explore.has("E")).toBe(true);
    expect(plan.explore.has("D")).toBe(true);
  });

  it("works the easiest cohort identity first", () => {
    const scores = new Map([
      ["A", 3900],
      ["C", 4000],
    ]);
    const ordered = orderCohortCandidates(
      [{ identity: "A" }, { identity: "C" }, { identity: "D" }],
      new Set(["A", "C"]),
      scores,
    );
    expect(ordered.map((row) => row.identity)).toEqual(["C", "A"]);
  });

  it("keeps explore on the least-used outside identity", () => {
    const ordered = orderExploreCandidates(
      [{ identity: "A" }, { identity: "B" }, { identity: "C" }],
      new Set(["A"]),
      new Map([
        ["B", 3],
        ["C", 0],
      ]),
    );
    expect(ordered.map((row) => row.identity)).toEqual(["C", "B"]);
  });
});
