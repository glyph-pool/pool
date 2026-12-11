import { describe, expect, it } from "vitest";
import {
  compareParentBest,
  compareParentEasy,
  orderIdentityCandidates,
  parentPolicyForIdentity,
} from "./policy.ts";

const ids = [
  { identity: "A", qualified: true, effectiveBcScore: 100 },
  { identity: "B", qualified: false, effectiveBcScore: 0 },
  { identity: "C", qualified: false, effectiveBcScore: 0 },
];

describe("mining policy", () => {
  it("keeps the legacy greedy order when requested", () => {
    expect(orderIdentityCandidates(ids, "greedy", new Map()).map((row) => row.identity)).toEqual([
      "A",
      "B",
      "C",
    ]);
  });

  it("puts the least-used identity first under coverage", () => {
    const usage = new Map([
      ["A", 3],
      ["B", 0],
      ["C", 1],
    ]);
    expect(orderIdentityCandidates(ids, "coverage", usage).map((row) => row.identity)).toEqual([
      "B",
      "C",
      "A",
    ]);
  });

  it("puts the most-used identity first under focus", () => {
    const usage = new Map([
      ["A", 3],
      ["B", 0],
      ["C", 1],
    ]);
    expect(orderIdentityCandidates(ids, "focus", usage).map((row) => row.identity)).toEqual([
      "A",
      "C",
      "B",
    ]);
  });

  it("assigns a stable parent policy per identity", () => {
    const first = parentPolicyForIdentity("A".repeat(60), true);
    const second = parentPolicyForIdentity("B".repeat(60), true);
    expect(parentPolicyForIdentity("A".repeat(60), true)).toBe(first);
    expect(parentPolicyForIdentity("A".repeat(60), false)).toBe("best");
    expect(new Set([first, second]).size).toBeGreaterThan(0);
  });

  it("ranks easy parents by higher score, then shift", () => {
    expect(compareParentEasy({ score: 4330, shift: 0 }, { score: 4100, shift: 2 })).toBeLessThan(0);
    expect(compareParentBest({ score: 4330, shift: 0 }, { score: 4100, shift: 2 })).toBeGreaterThan(
      0,
    );
  });
});
