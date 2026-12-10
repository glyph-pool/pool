import { describe, expect, it } from "vitest";
import { CraftQueue, type CraftWorker, type Seed } from "./crafter.ts";
import type { Design } from "./planner.ts";

type Net = { value: number };

const problem = {
  decode: (text: string): Net => JSON.parse(text) as Net,
  encode: (payload: Net) => JSON.stringify(payload),
  craftParams: (_payload: Net, _design: Design) => ({ salt: "s" }),
  replay: (parent: Net, seed: Seed) => ({ payload: { value: parent.value - Number(seed) }, error: parent.value - Number(seed) }),
};

const workers: CraftWorker[] = [
  { id: "w1", craft: async () => [1, 2] },
];

describe("craft queue", () => {
  it("replays seeds and keeps the best verified child under the limit", async () => {
    const nodes: { id: string; error: number }[] = [];
    const queue = new CraftQueue<Net>({
      workers,
      problem,
      store: {
        node: () => null,
        addNode: (input) => {
          const node = { id: input.id, error: input.error };
          nodes.push(node);
          return node;
        },
      },
      hooks: {
        maxChildError: () => 100,
        enqueue: () => {},
        nodeId: (_identity, _parent, seed) => `node-${String(seed)}`,
        event: () => {},
      },
    });
    const child = await queue.craftChild("id", { id: "p", payload: JSON.stringify({ value: 10 }), error: 10 }, {
      kind: "move",
      moves: [],
    }, "line");
    expect(child?.error).toBe(8);
    expect(nodes).toHaveLength(1);
  });

  it("returns null when no worker seed clears the chain limit", async () => {
    const queue = new CraftQueue<Net>({
      workers,
      problem,
      store: { node: () => null, addNode: (input) => ({ id: input.id, error: input.error }) },
      hooks: {
        maxChildError: () => 1,
        enqueue: () => {},
        nodeId: () => "node",
        event: () => {},
      },
    });
    const child = await queue.craftChild("id", { id: "p", payload: JSON.stringify({ value: 10 }), error: 10 }, {
      kind: "move",
      moves: [],
    }, "line");
    expect(child).toBeNull();
  });
});
