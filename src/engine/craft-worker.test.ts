import { describe, expect, it } from "vitest";
import { type CraftHit, type CraftQuery, type CraftScorer, seedOf } from "../qubic/crafter.ts";
import { QubicCraftWorker } from "./craft-worker.ts";
import {
  CraftDesignError,
  CraftQueue,
  CraftUnavailableError,
  CraftWorkerError,
  type Seed,
} from "./crafter.ts";
import type { Design } from "./planner.ts";

type Net = { value: number; ann: string };

const SEED = "11".repeat(32);
const PUB = "22".repeat(32);
const ANCHOR = "33".repeat(32);
const TARGETS = "1010";
const parentPayload = JSON.stringify({ ann: "ab", shift: 4 });

function request(design: Design) {
  return {
    identity: "rig-1",
    line: "line-1",
    payload: parentPayload,
    design,
    params: {
      seed: SEED,
      pub: PUB,
      targets: TARGETS,
      anchor: ANCHOR,
      salt: "42",
    },
    budgetMs: 5_000,
  };
}

function mockScorer(hits: readonly CraftHit[]) {
  const calls: CraftQuery[] = [];
  const scorer: CraftScorer = {
    craft: async (query: CraftQuery) => {
      calls.push(query);
      return hits;
    },
  };
  return { calls, scorer };
}

describe("qubic craft worker", () => {
  it("maps a move design to a scorer craft call and packs the hits", async () => {
    const { calls, scorer } = mockScorer([
      { counter: 11n, k: 0 },
      { counter: 12n, k: 0 },
    ]);
    const worker = new QubicCraftWorker({
      id: "craft-1",
      scorer,
      crafter: { want: 2, threads: 3 },
    });
    expect(worker.available).toBe(true);
    const seeds = await worker.craft(request({ kind: "move", moves: [[5, 9]] }));
    expect(seeds).toEqual([seedOf(1, 0, 11n).toString(), seedOf(1, 0, 12n).toString()]);
    expect(calls[0]).toMatchObject({
      ann: "ab",
      L: 1,
      K: 0,
      spec: "seq:1000:0:5:9",
      salt: "42",
      want: 2,
      maxTries: 2_000_000,
      threads: 3,
    });
    expect(calls[0]?.task).toMatchObject({
      seed: SEED,
      pub: PUB,
      targets: TARGETS,
      anchor: ANCHOR,
    });
  });

  it("chips a pipeline move into a seq spec", async () => {
    const { calls, scorer } = mockScorer([{ counter: 1n, k: 0 }]);
    const worker = new QubicCraftWorker({ id: "craft-1", scorer, crafter: { want: 1 } });
    await worker.craft(
      request({
        kind: "seq",
        moves: [
          [1, 2],
          [3, 4],
        ],
      }),
    );
    expect(calls[0]).toMatchObject({ L: 1, K: 0, spec: "seq:1000:8:1:2,3:4" });
  });

  it("chips a cutset into a long cut walk", async () => {
    const narrow = mockScorer([{ counter: 1n, k: 0 }]);
    const first = new QubicCraftWorker({
      id: "craft-1",
      scorer: narrow.scorer,
      crafter: { want: 1 },
    });
    await first.craft(
      request({
        kind: "cutset",
        moves: [
          [1, 2],
          [3, 4],
        ],
      }),
    );
    expect(narrow.calls[0]).toMatchObject({ L: 10, K: 36, spec: "cut:1:1,3" });

    const wide = mockScorer([{ counter: 1n, k: 0 }]);
    const second = new QubicCraftWorker({
      id: "craft-2",
      scorer: wide.scorer,
      crafter: { want: 1, cutK: 40 },
    });
    await second.craft(
      request({
        kind: "cutset",
        moves: [
          [1, 2],
          [3, 4],
          [5, 6],
          [7, 8],
        ],
      }),
    );
    expect(wide.calls[0]).toMatchObject({ L: 10, K: 40, spec: "cut:4:1,3,5,7" });
  });

  it("rejects a design it cannot express without calling the scorer", async () => {
    const { calls, scorer } = mockScorer([]);
    const worker = new QubicCraftWorker({ id: "craft-1", scorer, crafter: { want: 1 } });
    await expect(worker.craft(request({ kind: "unknown", moves: [] }))).rejects.toBeInstanceOf(
      CraftDesignError,
    );
    await expect(worker.craft(request({ kind: "move", moves: [] }))).rejects.toBeInstanceOf(
      CraftDesignError,
    );
    await expect(worker.craft(request({ kind: "move", moves: [[1]] }))).rejects.toBeInstanceOf(
      CraftDesignError,
    );
    expect(calls).toHaveLength(0);
  });

  it("fails typed when no scorer craft endpoint is configured", async () => {
    const worker = new QubicCraftWorker({ id: "craft-1", scorer: null });
    expect(worker.available).toBe(false);
    await expect(worker.craft(request({ kind: "move", moves: [[1, 2]] }))).rejects.toBeInstanceOf(
      CraftUnavailableError,
    );
  });

  it("propagates typed scorer errors and wraps untyped ones", async () => {
    const typed: CraftScorer = {
      craft: () => Promise.reject(new CraftUnavailableError("craft route missing")),
    };
    const missing = new QubicCraftWorker({ id: "craft-1", scorer: typed, crafter: { want: 1 } });
    await expect(missing.craft(request({ kind: "move", moves: [[1, 2]] }))).rejects.toBeInstanceOf(
      CraftUnavailableError,
    );

    const broken: CraftScorer = { craft: () => Promise.reject(new Error("connection reset")) };
    const worker = new QubicCraftWorker({ id: "craft-2", scorer: broken, crafter: { want: 1 } });
    await expect(worker.craft(request({ kind: "move", moves: [[1, 2]] }))).rejects.toBeInstanceOf(
      CraftWorkerError,
    );
  });

  it("rejects malformed scorer hits instead of packing them", async () => {
    const { scorer } = mockScorer([{ counter: 2n ** 44n, k: 0 }]);
    const worker = new QubicCraftWorker({ id: "craft-1", scorer, crafter: { want: 1 } });
    await expect(worker.craft(request({ kind: "move", moves: [[1, 2]] }))).rejects.toBeInstanceOf(
      CraftWorkerError,
    );
  });

  it("feeds verified scorer seeds back to the queue as nodes", async () => {
    const { calls, scorer } = mockScorer([{ counter: 3n, k: 0 }]);
    const worker = new QubicCraftWorker({ id: "craft-1", scorer, crafter: { want: 1 } });
    const nodes: { id: string; error: number }[] = [];
    const queue = new CraftQueue<Net>({
      workers: [worker],
      problem: {
        decode: (text: string): Net => JSON.parse(text) as Net,
        encode: (payload: Net) => JSON.stringify(payload),
        craftParams: () => ({
          seed: SEED,
          pub: PUB,
          targets: TARGETS,
          salt: "42",
        }),
        replay: (parent: Net, seed: Seed) => {
          const counter = Number(BigInt(seed as string) - (1n << 52n));
          return {
            payload: { ...parent, value: parent.value - counter },
            error: parent.value - counter,
          };
        },
      },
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
    const child = await queue.craftChild(
      "rig-1",
      { id: "p", payload: JSON.stringify({ value: 10, ann: "ab" }), error: 10 },
      { kind: "move", moves: [[1, 2]] },
      "line-1",
    );
    expect(child?.error).toBe(7);
    expect(nodes).toHaveLength(1);
    expect(calls[0]?.spec).toBe("seq:1000:0:1:2");
  });

  it("fails the queue typed when the worker has no scorer", async () => {
    const worker = new QubicCraftWorker({ id: "craft-1", scorer: null, slots: 2 });
    const queue = new CraftQueue<Net>({
      workers: [worker],
      problem: {
        decode: (text: string): Net => JSON.parse(text) as Net,
        encode: (payload: Net) => JSON.stringify(payload),
        craftParams: () => ({}),
        replay: (parent: Net) => ({ payload: parent, error: 0 }),
      },
      store: { node: () => null, addNode: (input) => ({ id: input.id, error: input.error }) },
      hooks: {
        maxChildError: () => 0,
        enqueue: () => {},
        nodeId: () => "n",
        event: () => {},
      },
    });
    expect(queue.available).toBe(false);
    await expect(
      queue.craftChild(
        "rig-1",
        { id: "p", payload: JSON.stringify({ value: 10, ann: "ab" }), error: 10 },
        { kind: "move", moves: [[1, 2]] },
        "line-1",
      ),
    ).rejects.toBeInstanceOf(CraftUnavailableError);
  });
});
