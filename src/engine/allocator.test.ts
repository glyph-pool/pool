import { describe, expect, it } from "vitest";
import { laneTargets, planMoves } from "./allocator.ts";
import type { EngineIdentity } from "./types.ts";

function identity(name: string, priority: number, weight: number, tips: number[]): EngineIdentity {
  return {
    name,
    priority,
    weight,
    lines: tips.map((tipError, index) => ({
      id: `${name}-${index}`,
      identity: name,
      kind: "walk" as const,
      tipError,
      createdAt: index,
    })),
  };
}

describe("engine allocator", () => {
  it("gives every active identity a floor, then distributes spare workers by weight", () => {
    const targets = laneTargets(6, [
      identity("alpha", 10, 2, [1, 2]),
      identity("beta", 5, 1, [3]),
      identity("idle", 1, 100, []),
    ]);
    expect(targets["alpha-0"]).toBeGreaterThanOrEqual(1);
    expect(targets["beta-0"]).toBeGreaterThanOrEqual(1);
    expect(targets["idle-0"]).toBeUndefined();
    expect(Object.values(targets).reduce((sum, value) => sum + value, 0)).toBe(6);
  });

  it("gives the best line the remainder and caps root lines", () => {
    const identityA: EngineIdentity = {
      name: "a",
      priority: 1,
      weight: 1,
      lines: [
        { id: "walk", identity: "a", kind: "walk", tipError: 10, createdAt: 0 },
        { id: "root", identity: "a", kind: "root", tipError: 1, createdAt: 1 },
      ],
    };
    const targets = laneTargets(6, [identityA], { rootLineMax: 2 });
    expect(targets.walk).toBe(4);
    expect(targets.root).toBe(2);
  });

  it("plans the fewest moves and parks unneeded workers on idle", () => {
    const moves = planMoves(
      [
        { id: "w1", lane: "a" },
        { id: "w2", lane: "a" },
        { id: "w3", lane: "b" },
      ],
      { a: 1, b: 1 },
    );
    expect(moves).toEqual({ w2: "idle" });
  });
});
