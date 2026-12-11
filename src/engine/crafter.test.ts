import { describe, expect, it, vi } from "vitest";
import {
  CraftQueue,
  CraftQueueFullError,
  CraftUnavailableError,
  type CraftWorker,
  CraftWorkerError,
  type Seed,
} from "./crafter.ts";
import type { Design } from "./planner.ts";

type Net = { value: number };

const problem = {
  decode: (text: string): Net => JSON.parse(text) as Net,
  encode: (payload: Net) => JSON.stringify(payload),
  craftParams: (_payload: Net, _design: Design) => ({ salt: "s" }),
  replay: (parent: Net, seed: Seed) => ({
    payload: { value: parent.value - Number(seed) },
    error: parent.value - Number(seed),
  }),
};

const workers: CraftWorker[] = [{ id: "w1", craft: async () => [1, 2] }];

const design: Design = { kind: "move", moves: [] };

function queueWith(
  options: {
    workers?: CraftWorker[];
    store?: {
      node(id: string): { id: string; identity: string; payload: string; error: number } | null;
      addNode(input: {
        id: string;
        identity: string;
        parent: string;
        seed: Seed;
        params: Record<string, unknown>;
        error: number;
        line: string;
        payload: string;
        tag: string;
      }): { id: string; error: number };
    };
    maxQueued?: number;
    maxChildError?: number;
  } = {},
) {
  const events: string[] = [];
  const queue = new CraftQueue<Net>({
    workers: options.workers ?? workers,
    problem,
    store: options.store ?? {
      node: () => null,
      addNode: (input) => ({ id: input.id, error: input.error }),
    },
    hooks: {
      maxChildError: () => options.maxChildError ?? 100,
      enqueue: () => {},
      nodeId: (_identity, _parent, seed) => `node-${String(seed)}`,
      event: (kind, _identity, text) => events.push(`${kind}:${text}`),
    },
    ...(options.maxQueued === undefined ? {} : { maxQueued: options.maxQueued }),
  });
  return { queue, events };
}

describe("craft queue", () => {
  it("replays seeds and keeps the best verified child under the limit", async () => {
    const nodes: { id: string; error: number }[] = [];
    const { queue } = queueWith({
      store: {
        node: () => null,
        addNode: (input) => {
          const node = { id: input.id, error: input.error };
          nodes.push(node);
          return node;
        },
      },
    });
    const child = await queue.craftChild(
      "id",
      { id: "p", payload: JSON.stringify({ value: 10 }), error: 10 },
      { kind: "move", moves: [] },
      "line",
    );
    expect(child?.error).toBe(8);
    expect(nodes).toHaveLength(1);
  });

  it("returns null when no worker seed clears the chain limit", async () => {
    const { queue } = queueWith({ maxChildError: 1 });
    const child = await queue.craftChild(
      "id",
      { id: "p", payload: JSON.stringify({ value: 10 }), error: 10 },
      design,
      "line",
    );
    expect(child).toBeNull();
  });

  it("verifies seeds through an asynchronous replay", async () => {
    const asyncProblem = {
      ...problem,
      replay: async (parent: Net, seed: Seed) => ({
        payload: { value: parent.value - Number(seed) },
        error: parent.value - Number(seed),
      }),
    };
    const queueAsync = new CraftQueue<Net>({
      workers: [{ id: "w", craft: async () => [2] }],
      problem: asyncProblem,
      store: { node: () => null, addNode: (input) => ({ id: input.id, error: input.error }) },
      hooks: {
        maxChildError: () => 100,
        enqueue: () => {},
        nodeId: () => "n",
        event: () => {},
      },
    });
    const child = await queueAsync.craftChild(
      "id",
      { id: "p", payload: JSON.stringify({ value: 10 }), error: 10 },
      design,
      "line",
    );
    expect(child?.error).toBe(8);
  });

  it("runs the highest priority line first when the queue is busy", async () => {
    const started: string[] = [];
    const gates: (() => void)[] = [];
    const gated: CraftWorker = {
      id: "w",
      slots: 1,
      craft: (request) => {
        started.push(request.line);
        const deferred = Promise.withResolvers<Seed[]>();
        gates.push(() => deferred.resolve([]));
        return deferred.promise;
      },
    };
    const { queue } = queueWith({ workers: [gated] });
    const first = queue.seeds("id", "{}", design, {}, 1, 1_000, "line-a");
    const second = queue.seeds("id", "{}", design, {}, 1, 1_000, "line-b");
    const third = queue.seeds("id", "{}", design, {}, 9, 1_000, "line-c");
    expect(started).toEqual(["line-a"]);
    expect(queue.queued).toBe(2);

    gates.shift()?.();
    await first;
    await Promise.resolve();
    expect(started).toEqual(["line-a", "line-c"]);

    gates.shift()?.();
    await third;
    await Promise.resolve();
    gates.shift()?.();
    await second;
    expect(started).toEqual(["line-a", "line-c", "line-b"]);
  });

  it("rejects instead of queueing past capacity", async () => {
    const gate = Promise.withResolvers<void>();
    const hanging: CraftWorker = {
      id: "w",
      craft: async () => {
        await gate.promise;
        return [];
      },
    };
    const { queue } = queueWith({ workers: [hanging], maxQueued: 1 });
    const first = queue.seeds("id", "{}", design, {}, 0);
    const second = queue.seeds("id", "{}", design, {}, 0);
    await expect(queue.seeds("id", "{}", design, {}, 0)).rejects.toBeInstanceOf(
      CraftQueueFullError,
    );
    expect(queue.queued).toBe(1);
    gate.resolve();
    await Promise.all([first, second]);
  });

  it("fails typed when no worker is available", async () => {
    const { queue } = queueWith({ workers: [] });
    expect(queue.available).toBe(false);
    await expect(queue.seeds("id", "{}", design, {}, 0)).rejects.toBeInstanceOf(
      CraftUnavailableError,
    );
  });

  it("fails typed instead of resolving empty when a worker throws", async () => {
    const { queue, events } = queueWith({
      workers: [
        {
          id: "w",
          craft: () => Promise.reject(new Error("scorer down")),
        },
      ],
    });
    await expect(queue.seeds("id", "{}", design, {}, 0)).rejects.toBeInstanceOf(CraftWorkerError);
    expect(events.some((event) => event.includes("scorer down"))).toBe(true);
  });

  it("rejects invalid worker seeds rather than trusting them", async () => {
    const { queue } = queueWith({
      workers: [{ id: "w", craft: async () => [Number.NaN] }],
    });
    await expect(queue.seeds("id", "{}", design, {}, 0)).rejects.toBeInstanceOf(CraftWorkerError);
  });

  it("does not call the store when verification finds no accepted child", async () => {
    const addNode = vi.fn(() => ({ id: "n", error: 0 }));
    const { queue } = queueWith({
      store: { node: () => null, addNode },
      maxChildError: 0,
    });
    const child = await queue.craftChild(
      "id",
      { id: "p", payload: JSON.stringify({ value: 10 }), error: 10 },
      design,
      "line",
    );
    expect(child).toBeNull();
    expect(addNode).not.toHaveBeenCalled();
  });
});
