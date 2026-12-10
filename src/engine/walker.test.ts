import { describe, expect, it } from "vitest";
import { Walker, type WalkerLine, type WalkerNode, type WalkerResult } from "./walker.ts";

type Net = { value: number };

function line(overrides: Partial<WalkerLine> = {}): WalkerLine {
  return {
    id: "line",
    identity: "id",
    kind: "walk",
    start: "root",
    tip: "root",
    state: "active",
    variant: null,
    note: "",
    ...overrides,
  };
}

function node(id: string, error: number): WalkerNode {
  return {
    id,
    identity: "id",
    parent: null,
    seed: null,
    params: {},
    error,
    line: "line",
    depth: 0,
    payload: JSON.stringify({ value: error }),
    chainRef: null,
    silentWalks: 0,
    tags: [],
  };
}

describe("line walker", () => {
  it("replays a result, verifies it, and advances the tip", async () => {
    const nodes = new Map<string, WalkerNode>([["root", node("root", 10)]]);
    const current = line();
    let posted = false;
    const walker = new Walker<Net>({
      lineId: "line",
      identity: "id",
      problem: {
        decode: (payload) => JSON.parse(payload) as Net,
        encode: (payload) => JSON.stringify(payload),
        error: (payload) => payload.value,
        jobParams: () => ({}),
        replay: (parent, seed) => {
          const value = parent.value - Number(seed);
          return { payload: { value }, error: value };
        },
      },
      store: {
        line: async () => current,
        node: async (id) => nodes.get(id) ?? null,
        addNode: async (input) => {
          const added: WalkerNode = { ...input, depth: 1, silentWalks: 0, tags: [] };
          nodes.set(added.id, added);
          return added;
        },
        setLine: async (_id, patch) => {
          Object.assign(current, patch);
        },
        setNodeSilentWalks: async () => {},
        tagNode: async () => {},
        nodesBelow: async () => [],
        event: async () => {},
      },
      pool: {
        postJob: async () => {
          posted = true;
          return { jobId: "job", told: 1 };
        },
        results: async (): Promise<WalkerResult[]> => [{ worker: "w", seed: 2, error: 8, t: 1 }],
      },
      hooks: {
        maxChildError: () => 100,
        enqueue: () => {},
        sleep: async () => {
          if (posted) current.state = "retired";
        },
        now: () => 1,
        nodeId: () => "child",
      },
    });
    await walker.run();
    expect(current.tip).toBe("child");
    expect(nodes.get("child")?.error).toBe(8);
  });
});
