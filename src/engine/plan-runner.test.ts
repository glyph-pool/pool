import { describe, expect, it } from "vitest";
import type { CraftQueue } from "./crafter.ts";
import { PlanRunner, type PlanRunnerNode, type PlanRunnerStore } from "./plan-runner.ts";
import type { Design, Plan } from "./planner.ts";

function node(id: string, error: number): PlanRunnerNode {
  return { id, identity: "a", error, payload: JSON.stringify({ error }) };
}

function store(nodes: PlanRunnerNode[]): PlanRunnerStore {
  return {
    async node(id) {
      return nodes.find((entry) => entry.id === id) ?? null;
    },
    async bestNode() {
      return [...nodes].sort((a, b) => a.error - b.error)[0] ?? null;
    },
    async addPlan() {},
    async plans() {
      return [];
    },
    async setPlanState() {},
  };
}

const planner = {
  plan(startNode: string): Plan {
    return { startNode, steps: [], predicted: [] };
  },
};

const lines = { add: async () => null };

describe("plan runner doctor rungs", () => {
  it("queues every plan start through the replan suppression", async () => {
    const runner = new PlanRunner<number>({
      planner,
      crafts: { available: true } as unknown as CraftQueue<number>,
      store: store([node("s1", 10), node("s2", 20)]),
      lines,
    });
    expect(await runner.runRung("a", { kind: "plan", starts: ["s1", "s2"] }, "doctor")).toEqual({
      planned: 2,
      child: null,
    });
    expect(await runner.runRung("a", { kind: "plan", starts: ["s1", "s2"] }, "doctor")).toEqual({
      planned: 0,
      child: null,
    });
  });

  it("crafts decouple designs from the start and opens a walk line on the first child", async () => {
    const designs: Design[] = [
      { kind: "moves", moves: [1], note: "first" },
      { kind: "moves", moves: [2], note: "second" },
    ];
    const calls: { design: Design; priority: number; tag: string }[] = [];
    const added: { identity: string; kind: string; start: string; note: string }[] = [];
    const runner = new PlanRunner<number>({
      planner,
      crafts: {
        available: true,
        async craftChild(
          _identity: string,
          _parent: { id: string; payload: string; error: number },
          design: Design,
          _line: string,
          priority?: number,
          _budget?: number,
          tag?: string,
        ) {
          calls.push({ design, priority: priority ?? 0, tag: tag ?? "crafted" });
          return design.note === "second" ? { id: "child", error: 5 } : null;
        },
      } as unknown as CraftQueue<number>,
      store: store([node("best", 10)]),
      lines: {
        async add(identity, kind, start, note) {
          added.push({ identity, kind, start, note });
          return null;
        },
      },
      decoupler: { designs: () => designs },
    });
    expect(
      await runner.runRung("a", { kind: "decouple", tries: 2, starts: ["best"] }, "doctor coupled"),
    ).toEqual({ planned: 0, child: "child" });
    expect(calls).toEqual([
      { design: designs[0], priority: 8, tag: "decoupled" },
      { design: designs[1], priority: 8, tag: "decoupled" },
    ]);
    expect(added).toEqual([
      { identity: "a", kind: "walk", start: "child", note: "decoupling child (moves: second)" },
    ]);
  });

  it("does nothing when the decoupler or craft workers are absent", async () => {
    const runner = new PlanRunner<number>({
      planner,
      crafts: { available: false } as unknown as CraftQueue<number>,
      store: store([node("best", 10)]),
      lines,
      decoupler: { designs: () => [{ kind: "moves", moves: [] }] },
    });
    expect(
      await runner.runRung("a", { kind: "decouple", tries: 1, starts: ["best"] }, "doctor"),
    ).toEqual({
      planned: 0,
      child: null,
    });
  });
});
