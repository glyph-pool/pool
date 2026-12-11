import { describe, expect, it } from "vitest";
import { allocate, laneTargets, planMoves } from "./allocator.ts";
import type { DoctorView, EngineIdentity, EngineLine, EnginePolicy } from "./types.ts";

function view(name: string, overrides: Partial<DoctorView> = {}): DoctorView {
  return {
    identity: name,
    priority: 1,
    bestError: 100,
    children: 1,
    lines: 1,
    lineStarts: [],
    lastGainAt: 0,
    decoupledState: "coupled",
    stalledMs: 0,
    ...overrides,
  };
}

function identity(
  name: string,
  weight: number,
  lines: { id: string; kind: "walk" | "root"; tipError: number | null }[],
  viewOverrides: Partial<DoctorView> = {},
): EngineIdentity {
  return {
    name,
    weight,
    view: view(name, viewOverrides),
    lines: lines.map((line, index): EngineLine => ({ ...line, identity: name, createdAt: index })),
  };
}

const policy: EnginePolicy = {
  classify: () => "stalled",
  freshStart: () => null,
  priority: (live) => live.priority,
};

function total(targets: Record<string, number>): number {
  return Object.values(targets).reduce((sum, value) => sum + value, 0);
}

describe("engine allocator", () => {
  it("gives every active identity a floor, then distributes spare workers by weight", () => {
    const targets = laneTargets(
      6,
      [
        identity("alpha", 2, [
          { id: "alpha-0", kind: "walk", tipError: 1 },
          { id: "alpha-1", kind: "walk", tipError: 2 },
        ]),
        identity("beta", 1, [{ id: "beta-0", kind: "walk", tipError: 3 }]),
        identity("idle", 100, []),
      ],
      policy,
    );
    expect(targets["alpha-0"]).toBeGreaterThanOrEqual(1);
    expect(targets["beta-0"]).toBeGreaterThanOrEqual(1);
    expect(targets["idle-0"]).toBeUndefined();
    expect(total(targets)).toBe(6);
  });

  it("takes priority from the policy view rather than the stored weight", () => {
    const targets = laneTargets(
      3,
      [
        identity("low", 1000, [{ id: "low-0", kind: "walk", tipError: 1 }], { priority: 1 }),
        identity("high", 1, [{ id: "high-0", kind: "walk", tipError: 2 }], { priority: 9 }),
      ],
      // The ranking policy can raise an identity that is close to the cutoff.
      { ...policy, priority: (live) => live.priority * 10 },
    );
    expect(targets["high-0"]).toBe(2);
    expect(targets["low-0"]).toBe(1);
  });

  it("multiplies the configured weight by the doctor boost", () => {
    const active = [
      identity("alpha", 1, [{ id: "alpha-0", kind: "walk", tipError: 1 }]),
      identity("beta", 1, [{ id: "beta-0", kind: "walk", tipError: 2 }]),
    ];
    const plain = laneTargets(6, active, policy, { rootLineMax: 2 });
    const boosted = laneTargets(6, active, policy, {
      rootLineMax: 2,
      boost: (name) => (name === "beta" ? 3 : 1),
    });
    expect(plain["alpha-0"]).toBe(3);
    expect(plain["beta-0"]).toBe(3);
    expect(boosted["beta-0"]).toBeGreaterThan(boosted["alpha-0"] ?? 0);
  });

  it("gives the best line the remainder and caps root lines", () => {
    const targets = laneTargets(
      6,
      [
        identity("a", 1, [
          { id: "walk", kind: "walk", tipError: 10 },
          { id: "root", kind: "root", tipError: 1 },
        ]),
      ],
      policy,
      { rootLineMax: 2 },
    );
    expect(targets.walk).toBe(4);
    expect(targets.root).toBe(2);
  });

  it("serves the highest-priority identities when workers are short", () => {
    const targets = laneTargets(
      1,
      [
        identity("a", 1, [{ id: "a-0", kind: "walk", tipError: 1 }], { priority: 1 }),
        identity("b", 1, [{ id: "b-0", kind: "walk", tipError: 1 }], { priority: 5 }),
      ],
      policy,
    );
    expect(targets).toEqual({ "b-0": 1 });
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

  it("keeps a worker assigned to exactly one line", () => {
    const decision = allocate(
      [
        { id: "w1", lane: "idle" },
        { id: "w2", lane: "idle" },
      ],
      [identity("a", 1, [{ id: "a-0", kind: "walk", tipError: 1 }])],
      policy,
    );
    expect(Object.values(decision.moves)).toEqual(["a-0", "a-0"]);
    expect(decision.targets).toEqual({ "a-0": 2 });
  });
});
