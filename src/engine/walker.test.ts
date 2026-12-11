import { afterEach, describe, expect, it } from "vitest";
import type { LineParent } from "./types.ts";
import {
  type Awaitable,
  LineRuntime,
  type LineRuntimeOptions,
  type LineStore,
  type LineView,
  overCap,
  type Seed,
  Walker,
  type WalkerHooks,
  type WalkerLine,
  type WalkerNode,
  type WalkerPool,
  type WalkerProblem,
  type WalkerResult,
} from "./walker.ts";

type Net = { value: number };

interface State {
  lines: Map<string, WalkerLine>;
  nodes: Map<string, WalkerNode>;
  events: { kind: string; identity: string | null; text: string }[];
  posts: { line: string; params: Record<string, unknown> }[];
  drops: string[];
  enqueued: string[];
  polls: WalkerResult[][];
  poll: number;
  sleeps: number;
  onSleep?: (state: State) => void;
  onPost?: (state: State, line: string) => Promise<void> | void;
}

function node(id: string, error: number, overrides: Partial<WalkerNode> = {}): WalkerNode {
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
    ...overrides,
  };
}

function line(id: string, overrides: Partial<WalkerLine> = {}): WalkerLine {
  return {
    id,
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

interface HarnessOptions {
  lines?: WalkerLine[];
  nodes?: WalkerNode[];
  maxChildError?: number;
  replay?: (
    parent: Net,
    seed: Seed,
    params: Record<string, unknown>,
  ) => Awaitable<{ payload: Net; error: number }>;
  jobParams?: (payload: Net, variant: unknown) => Record<string, unknown>;
  parentInfo?: (payload: Net) => LineParent | null;
  rootVariants?: (payload: Net) => Awaitable<unknown[]>;
  polls?: WalkerResult[][];
  onSleep?: (state: State) => void;
  onPost?: (state: State, line: string) => Promise<void> | void;
}

interface Harness {
  state: State;
  store: LineStore;
  pool: WalkerPool;
  hooks: WalkerHooks;
  problem: WalkerProblem<Net>;
}

function harness(options: HarnessOptions = {}): Harness {
  const state: State = {
    lines: new Map((options.lines ?? [line("line")]).map((entry) => [entry.id, entry])),
    nodes: new Map((options.nodes ?? [node("root", 10)]).map((entry) => [entry.id, entry])),
    events: [],
    posts: [],
    drops: [],
    enqueued: [],
    polls: options.polls ?? [],
    poll: 0,
    sleeps: 0,
    ...(options.onSleep === undefined ? {} : { onSleep: options.onSleep }),
    ...(options.onPost === undefined ? {} : { onPost: options.onPost }),
  };

  const store: LineStore = {
    line: async (id) => state.lines.get(id) ?? null,
    node: async (id) => state.nodes.get(id) ?? null,
    addNode: async (input) => {
      const parent = input.parent ? state.nodes.get(input.parent) : null;
      const added: WalkerNode = {
        ...input,
        depth: parent ? parent.depth + 1 : 0,
        silentWalks: 0,
        tags: [...(input.tags ?? [])],
      };
      state.nodes.set(added.id, added);
      return added;
    },
    setLine: async (id, patch) => {
      const current = state.lines.get(id);
      if (current) Object.assign(current, patch);
    },
    setNodeSilentWalks: async (id, walks) => {
      const current = state.nodes.get(id);
      if (current) current.silentWalks = walks;
    },
    tagNode: async (id, tag) => {
      const current = state.nodes.get(id);
      if (current && !current.tags.includes(tag)) current.tags.push(tag);
    },
    nodesBelow: async (identity, lineId, maxError, excludeTag) => {
      return [...state.nodes.values()]
        .filter(
          (entry) =>
            entry.identity === identity &&
            entry.line === lineId &&
            entry.error <= maxError &&
            !entry.tags.includes(excludeTag),
        )
        .sort((left, right) => left.error - right.error)
        .slice(0, 1);
    },
    event: async (kind, identity, text) => {
      state.events.push({ kind, identity, text });
    },
    addLine: async (input) => {
      const added: WalkerLine = {
        id: input.id,
        identity: input.identity,
        kind: input.kind,
        start: input.start,
        tip: input.start,
        state: "active",
        variant: input.variant,
        note: input.note ?? "",
      };
      state.lines.set(added.id, added);
      return added;
    },
    lines: async (identity) =>
      [...state.lines.values()].filter(
        (entry) =>
          entry.state === "active" && (identity === undefined || entry.identity === identity),
      ),
    countLines: async (identity) =>
      [...state.lines.values()].filter((entry) => entry.identity === identity).length,
  };

  const pool: WalkerPool = {
    postJob: async (id, _payload, params) => {
      state.posts.push({ line: id, params });
      if (state.onPost) await state.onPost(state, id);
      return { jobId: `job-${state.posts.length}`, told: 1 };
    },
    results: async () => {
      const next = state.polls[state.poll] ?? [];
      state.poll += 1;
      return next;
    },
    drop: async (id) => {
      state.drops.push(id);
    },
  };

  const hooks: WalkerHooks = {
    maxChildError: () => options.maxChildError ?? 100,
    enqueue: (added) => {
      state.enqueued.push(added.id);
    },
    sleep: async () => {
      state.sleeps += 1;
      state.onSleep?.(state);
    },
    now: () => 1_000,
    nodeId: (_identity, parent, seed) => `${parent}:${String(seed)}`,
  };

  const problem: WalkerProblem<Net> = {
    decode: (payload) => JSON.parse(payload) as Net,
    encode: (payload) => JSON.stringify(payload),
    error: (payload) => payload.value,
    jobParams: options.jobParams ?? ((_payload, variant) => ({ variant })),
    replay:
      options.replay ??
      ((parent, seed) => {
        const value = parent.value - Number(seed);
        return { payload: { value }, error: value };
      }),
    ...(options.parentInfo === undefined ? {} : { parentInfo: options.parentInfo }),
    ...(options.rootVariants === undefined ? {} : { rootVariants: options.rootVariants }),
  };

  return { state, store, pool, hooks, problem };
}

function walker(
  source: Harness,
  options: {
    lineId?: string;
    silentWalks?: number;
    failoverMargin?: number;
    rootVariantWalks?: number;
  } = {},
): Walker<Net> {
  return new Walker<Net>({
    lineId: options.lineId ?? "line",
    identity: "id",
    problem: source.problem,
    store: source.store,
    pool: source.pool,
    hooks: source.hooks,
    options: {
      pollMs: 0,
      silentWalks: options.silentWalks ?? 5_000,
      failoverMargin: options.failoverMargin ?? 50,
      rootVariantWalks: options.rootVariantWalks ?? 2_000,
    },
  });
}

/** All fake IO settles immediately; drain the microtask chain it starts. */
const settle = async (rounds = 50): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
};

describe("line walker", () => {
  it("replays a result, verifies it, and advances the tip", async () => {
    const source = harness({ nodes: [node("root", 10)] });
    const walk = walker(source);
    expect(await walk.open()).toBe(true);
    await walk.post();
    expect(await walk.ingest([{ worker: "w", seed: 2, error: 8, t: 1 }])).toBe(true);

    expect(source.state.nodes.get("root:2")?.error).toBe(8);
    expect(source.state.lines.get("line")?.tip).toBe("root:2");
    expect(walk.parent?.id).toBe("root:2");
    expect(source.state.enqueued).toEqual(["root:2"]);
    expect(source.state.events.some((event) => event.kind === "gain")).toBe(true);
  });

  it("awaits an asynchronous replay hook and drops a result whose replay disagrees", async () => {
    let calls = 0;
    const source = harness({
      nodes: [node("root", 10)],
      replay: async (parent, seed) => {
        calls += 1;
        const value = parent.value - Number(seed);
        return { payload: { value }, error: value };
      },
    });
    const walk = walker(source);
    await walk.open();
    await walk.post();
    // Reported 8, replay 9: the worker is not trusted.
    expect(await walk.ingest([{ worker: "w", seed: 1, error: 8, t: 1 }])).toBe(false);
    expect(calls).toBe(1);
    expect(source.state.nodes.has("root:1")).toBe(false);
    expect(source.state.events.some((event) => event.kind === "verify")).toBe(true);
    expect(source.state.lines.get("line")?.tip).toBe("root");
  });

  it("does not add a child twice", async () => {
    const source = harness({
      nodes: [node("root", 10), node("root:2", 8)],
    });
    const walk = walker(source);
    await walk.open();
    await walk.post();
    expect(await walk.ingest([{ worker: "w", seed: 2, error: 8, t: 1 }])).toBe(false);
    expect(source.state.enqueued).toEqual([]);
  });

  it("accepts a child only when it strictly beats the parent on a walk line", async () => {
    const source = harness({ nodes: [node("root", 10)] });
    const walk = walker(source);
    await walk.open();
    await walk.post();
    expect(await walk.ingest([{ worker: "w", seed: 0, error: 10, t: 1 }])).toBe(false);
    expect(source.state.nodes.has("root:0")).toBe(false);
  });

  it("turns a root line into a walk line on the first accepted child", async () => {
    const source = harness({
      lines: [line("line", { kind: "root" })],
      nodes: [node("root", 1_000)],
      maxChildError: 100,
      rootVariants: () => [{ cut: [1] }, { cut: [2] }],
      replay: () => ({ payload: { value: 100 }, error: 100 }),
    });
    const walk = walker(source);
    await walk.open();
    await walk.post();
    expect(source.state.posts[0]?.params).toEqual({ variant: { cut: [1] } });
    expect(await walk.ingest([{ worker: "w", seed: 7, error: 100, t: 1 }])).toBe(true);

    expect(source.state.lines.get("line")?.kind).toBe("walk");
    expect(source.state.lines.get("line")?.tip).toBe("root:7");
    expect(walk.parent?.id).toBe("root:7");
  });

  it("rejects a root child above the chain limit and keeps the root line", async () => {
    const source = harness({
      lines: [line("line", { kind: "root" })],
      nodes: [node("root", 1_000)],
      maxChildError: 100,
    });
    const walk = walker(source);
    await walk.open();
    await walk.post();
    expect(await walk.ingest([{ worker: "w", seed: 900, error: 101, t: 1 }])).toBe(false);
    expect(source.state.lines.get("line")?.kind).toBe("root");
    expect(source.state.lines.get("line")?.tip).toBe("root");
  });

  it("cycles root variants after their walk budget", async () => {
    const current = line("line", { kind: "root" });
    const source = harness({
      lines: [current],
      nodes: [node("root", 1_000, { silentWalks: 0 })],
      maxChildError: 0,
      rootVariants: () => ["a", "b"],
      polls: [
        [{ worker: "w", seed: 1, error: 1e9, t: 1 }],
        [{ worker: "w", seed: 1, error: 1e9, t: 2 }],
      ],
      onSleep: (state) => {
        if (state.sleeps >= 2) {
          const entry = state.lines.get("line");
          if (entry) entry.state = "retired";
        }
      },
    });
    const walk = walker(source, { rootVariantWalks: 1 });
    await walk.run();
    expect(source.state.posts.map((post) => post.params.variant)).toEqual(["a", "b"]);
    expect(source.state.events.some((event) => event.kind === "root")).toBe(true);
  });

  it("fails over from a silent parent to the next non-silent node", async () => {
    const current = line("line");
    const source = harness({
      lines: [current],
      nodes: [node("root", 10), node("older", 12)],
      polls: [[{ worker: "w", seed: 99, error: 20, t: 1 }]],
      onSleep: (state) => {
        if (state.sleeps >= 1) current.state = "retired";
      },
    });
    const walk = walker(source, { silentWalks: 1 });
    await walk.run();

    expect(source.state.nodes.get("root")?.tags).toEqual(["silent"]);
    expect(source.state.nodes.get("root")?.silentWalks).toBe(1);
    expect(walk.parent?.id).toBe("older");
    expect(source.state.lines.get("line")?.tip).toBe("root");
    expect(source.state.events.some((event) => event.text.includes("walking older"))).toBe(true);
  });

  it("keeps walking a parent that has not reached the silent threshold", async () => {
    const current = line("line");
    const source = harness({
      lines: [current],
      nodes: [node("root", 10)],
      polls: [[{ worker: "w", seed: 99, error: 20, t: 1 }]],
      onSleep: (state) => {
        if (state.sleeps >= 1) current.state = "retired";
      },
    });
    const walk = walker(source, { silentWalks: 5 });
    await walk.run();

    expect(source.state.nodes.get("root")?.tags).toEqual([]);
    expect(walk.parent?.id).toBe("root");
  });

  it("exhausts a walk line when every node within the failover margin is silent", async () => {
    const current = line("line");
    const source = harness({
      lines: [current],
      nodes: [node("root", 10)],
      polls: [[{ worker: "w", seed: 99, error: 20, t: 1 }]],
    });
    const walk = walker(source, { silentWalks: 1, failoverMargin: 0 });
    await walk.run();

    expect(current.state).toBe("exhausted");
    expect(source.state.events.some((event) => event.text.includes("line exhausted"))).toBe(true);
  });

  it("does not fail over to a node outside the margin", async () => {
    const current = line("line");
    const source = harness({
      lines: [current],
      nodes: [node("root", 10), node("far", 100)],
      polls: [[{ worker: "w", seed: 99, error: 20, t: 1 }]],
    });
    const walk = walker(source, { silentWalks: 1, failoverMargin: 5 });
    await walk.run();

    expect(current.state).toBe("exhausted");
    expect(source.state.nodes.get("far")?.tags).toEqual([]);
  });

  it("keeps exactly one child per verified (parent, seed, params)", () => {
    const source = harness();
    const hooks = source.hooks;
    const first = hooks.nodeId("id", "root", 1, { salt: "a", arms: [] });
    const reordered = hooks.nodeId("id", "root", 1, { arms: [], salt: "a" });
    expect(first).toBe(reordered);
  });
});

describe("line runtime", () => {
  const started: LineRuntime<Net>[] = [];

  const runtimeFor = (
    source: Harness,
    options: Partial<LineRuntimeOptions> = {},
    pool: WalkerPool = source.pool,
    problem: WalkerProblem<Net> = source.problem,
  ): LineRuntime<Net> => {
    const runtime = new LineRuntime<Net>({
      problem,
      store: source.store,
      pool,
      hooks: source.hooks,
      options: { maxLinesPerIdentity: 4, walker: { pollMs: 0 }, ...options },
    });
    started.push(runtime);
    return runtime;
  };

  afterEach(async () => {
    for (const runtime of started.splice(0)) await runtime.stop();
    await settle();
  });

  it("mints sequential line ids and walks one line per identity", async () => {
    const source = harness({ lines: [], nodes: [node("root", 10)] });
    const runtime = runtimeFor(source);
    const first = await runtime.add("id", "walk", "root");
    const second = await runtime.add("id", "walk", "root");
    expect(first.id).toBe("id-walk1");
    expect(second.id).toBe("id-walk2");

    await runtime.sync();
    // One GPP session per identity: only the served line posts a job.
    expect(runtime.running()).toEqual(["id-walk1"]);
    await settle();
    expect(source.state.posts.map((post) => post.line)).toEqual(["id-walk1"]);
  });

  it("walks one line for each identity and follows an explicit served choice", async () => {
    const source = harness({
      lines: [
        line("id-walk1", { start: "a", tip: "a" }),
        line("id-walk2", { start: "b", tip: "b" }),
        line("other-walk1", { identity: "other", start: "c", tip: "c" }),
      ],
      nodes: [node("a", 5), node("b", 8), node("c", 30, { identity: "other" })],
    });
    const runtime = runtimeFor(source, {
      served: (identity) => (identity === "id" ? "id-walk2" : "other-walk1"),
    });
    await runtime.sync();
    expect(runtime.running().sort()).toEqual(["id-walk2", "other-walk1"]);
    expect(await runtime.served("id")).toMatchObject({ line: { id: "id-walk2" } });
  });

  it("promotes the next line when the served line is retired", async () => {
    const source = harness({
      lines: [
        line("id-walk1", { start: "a", tip: "a" }),
        line("id-walk2", { start: "b", tip: "b" }),
      ],
      nodes: [node("a", 5), node("b", 8)],
    });
    const runtime = runtimeFor(source);
    await runtime.sync();
    expect(runtime.running()).toEqual(["id-walk1"]);
    await runtime.retire("id-walk1", "doctor");
    await runtime.sync();
    await settle();
    expect(runtime.running()).toEqual(["id-walk2"]);
  });

  it("retires the worst lines above the per-identity cap", async () => {
    const source = harness({
      lines: [
        line("id-walk1", { start: "a", tip: "a" }),
        line("id-walk2", { start: "b", tip: "b" }),
      ],
      nodes: [node("a", 5), node("b", 8), node("c", 20)],
    });
    const runtime = runtimeFor(source, { maxLinesPerIdentity: 1 });
    const added = await runtime.add("id", "walk", "c");

    expect(source.state.lines.get("id-walk1")?.state).toBe("active");
    expect(source.state.lines.get("id-walk2")?.state).toBe("retired");
    expect(source.state.lines.get(added.id)?.state).toBe("retired");
  });

  it("stops the walker and drops the lane when a line is retired", async () => {
    const source = harness({ lines: [], nodes: [node("root", 10)] });
    const runtime = runtimeFor(source);
    const created = await runtime.add("id", "walk", "root");
    await runtime.sync();
    await runtime.retire(created.id, "superseded");
    await runtime.sync();
    await settle();

    expect(source.state.drops).toContain(created.id);
    expect(source.state.lines.get(created.id)?.state).toBe("retired");
    expect(source.state.lines.get(created.id)?.note).toBe("superseded");
  });

  it("exposes the line parent and job params for a job adapter", async () => {
    const source = harness({
      lines: [line("id-walk1", { start: "root", tip: "root" })],
      nodes: [node("root", 42)],
      parentInfo: () => ({ ann: "ab", shift: 3, score: 42 }),
      jobParams: (_payload, variant) => ({ salt: 9, variant }),
    });
    const runtime = runtimeFor(source);
    const view = await runtime.view("id-walk1");

    expect(view?.node.id).toBe("root");
    expect(view?.payload).toEqual({ value: 42 });
    expect(view?.params).toEqual({ salt: 9, variant: null });
    expect(view?.parent).toEqual({ ann: "ab", shift: 3, score: 42 });
    expect(view?.tipError).toBe(42);
  });

  it("reports the walking parent, not the tip, after failover", async () => {
    const current = line("id-walk1", { start: "root", tip: "root" });
    const source = harness({
      lines: [current],
      nodes: [node("root", 10, { line: "id-walk1" }), node("older", 12, { line: "id-walk1" })],
      polls: [
        [{ worker: "w", seed: 99, error: 20, t: 1 }],
        [{ worker: "w", seed: 99, error: 20, t: 2 }],
      ],
    });
    const seen: LineView<Net>[] = [];
    let posts = 0;
    const pool: WalkerPool = {
      postJob: async (id, _payload, params) => {
        posts += 1;
        if (posts === 2) {
          const view = await runtime.view(id);
          if (view) seen.push(view);
          current.state = "retired";
        }
        source.state.posts.push({ line: id, params });
        return { jobId: `job-${posts}`, told: 1 };
      },
      results: source.pool.results,
    };
    const runtime = runtimeFor(
      source,
      { walker: { pollMs: 0, silentWalks: 1, failoverMargin: 50 } },
      pool,
    );
    await runtime.sync();
    await settle();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.node.id).toBe("older");
    expect(seen[0]?.line.tip).toBe("root");
  });

  it("picks the active line with the best tip", async () => {
    const source = harness({
      lines: [
        line("id-walk1", { start: "a", tip: "a" }),
        line("id-walk2", { start: "b", tip: "b" }),
      ],
      nodes: [node("a", 10), node("b", 4)],
    });
    const runtime = runtimeFor(source);
    const served = await runtime.served("id");
    expect(served?.line.id).toBe("id-walk2");
    expect(served?.tipError).toBe(4);
  });

  it("restarts a walker that died on a line that is still active", async () => {
    const source = harness({ lines: [], nodes: [node("root", 10, { payload: "boom" })] });
    const runtime = runtimeFor(source, {}, source.pool, {
      ...source.problem,
      decode: () => {
        throw new Error("undecodable");
      },
    });
    await runtime.add("id", "walk", "root");
    await runtime.sync();
    await settle();
    expect(source.state.events.some((event) => event.kind === "crash")).toBe(true);

    await runtime.sync();
    expect(runtime.running()).toContain("id-walk1");
  });

  it("does not start walkers after the runtime is stopped", async () => {
    const source = harness({ lines: [], nodes: [node("root", 10)] });
    const runtime = runtimeFor(source);
    await runtime.add("id", "walk", "root");
    await runtime.stop();
    await runtime.sync();
    expect(runtime.running()).toEqual([]);
  });
});

describe("line cap selection", () => {
  it("keeps the best tips and, on ties, the newer line", () => {
    expect(
      overCap(
        [
          { id: "old", tipError: 5 },
          { id: "new", tipError: 5 },
          { id: "worst", tipError: 9 },
        ],
        2,
      ),
    ).toEqual(["worst"]);
    expect(overCap([{ id: "a", tipError: 1 }], 1)).toEqual([]);
    expect(overCap([{ id: "a", tipError: null }], 0)).toEqual(["a"]);
  });
});
