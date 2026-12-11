import { describe, expect, it } from "vitest";
import { QubicPolicy, type QubicPolicyFetch, type QubicPolicyView } from "./policy.ts";

function view(overrides: Partial<QubicPolicyView> = {}): QubicPolicyView {
  return {
    identity: "identity",
    priority: 1,
    bestError: 100,
    children: 1,
    lines: 1,
    lineStarts: [],
    lastGainAt: 0,
    decoupledState: "decoupled",
    stalledMs: 0,
    ...overrides,
  };
}

function response(body: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
  } as Response;
}

function tracked(handler: () => unknown): { fetch: QubicPolicyFetch; calls: () => number } {
  let count = 0;
  return {
    fetch: async () => {
      count += 1;
      return response(handler());
    },
    calls: () => count,
  };
}

describe("qubic policy classification", () => {
  it("treats an identity without a child as a root", () => {
    const policy = new QubicPolicy();
    expect(policy.classify(view({ bestError: null, children: 0 }))).toBe("root");
    expect(policy.classify(view({ bestError: 120, children: 0 }))).toBe("root");
  });

  it("classifies coupled networks as coupled, or stalled below a wall", () => {
    const open = new QubicPolicy();
    expect(open.classify(view({ decoupledState: "coupled", bestError: 9000 }))).toBe("coupled");
    expect(open.classify(view({ decoupledState: "decoupled" }))).toBe("stalled");

    const walled = new QubicPolicy({ wall: 4050 });
    expect(walled.classify(view({ decoupledState: "coupled", bestError: 4050 }))).toBe("stalled");
    expect(walled.classify(view({ decoupledState: "coupled", bestError: 4051 }))).toBe("coupled");
    expect(walled.classify(view({ decoupledState: "decoupled", bestError: 9000 }))).toBe("stalled");
  });
});

describe("qubic policy seat cutoff", () => {
  it("uses the rank of the last public seat, folding in shift", async () => {
    const policy = new QubicPolicy({
      cutoffUrl: "https://rank.test/computors",
      seats: 2,
      fetch: async () =>
        response({
          computors: [
            { score: 4000, shift: 0 },
            { score: 4100, shift: 0 },
            { score: 3900, shift: 1 },
          ],
        }),
    });
    // Ranks: 3900 - 100000, 4000, 4100. The second seat is 4000.
    await expect(policy.cutoff()).resolves.toBe(4000);
    expect(policy.cachedCutoff()).toBe(4000);
  });

  it("accepts a plain array or an items envelope and skips unusable rows", async () => {
    for (const payload of [
      [{ score: 10 }, { score: 20 }],
      {
        items: [{ score: "10", shift: null }, { nope: true }, { score: "20", shift: 0 }],
      },
    ]) {
      const policy = new QubicPolicy({
        cutoffUrl: "https://rank.test/computors",
        seats: 2,
        fetch: async () => response(payload),
      });
      await expect(policy.cutoff()).resolves.toBe(20);
    }
  });

  it("returns null when the ranking has fewer rows than seats", async () => {
    const policy = new QubicPolicy({
      cutoffUrl: "https://rank.test/computors",
      seats: 3,
      fetch: async () => response([{ score: 10 }, { score: 20 }]),
    });
    await expect(policy.cutoff()).resolves.toBeNull();
  });

  it("caches the cutoff for the TTL and shares one concurrent fetch", async () => {
    let now = 1_000;
    const source = tracked(() => [{ score: 10 }, { score: 20 }]);
    const policy = new QubicPolicy({
      cutoffUrl: "https://rank.test/computors",
      seats: 2,
      cutoffTtlMs: 600_000,
      now: () => now,
      fetch: source.fetch,
    });

    const [first, second] = await Promise.all([policy.cutoff(), policy.cutoff()]);
    expect(first).toBe(20);
    expect(second).toBe(20);
    expect(source.calls()).toBe(1);

    now += 599_999;
    await expect(policy.cutoff()).resolves.toBe(20);
    expect(source.calls()).toBe(1);

    now += 1;
    await expect(policy.cutoff()).resolves.toBe(20);
    expect(source.calls()).toBe(2);
  });

  it("keeps the last good cutoff when a refresh fails or is malformed", async () => {
    let now = 0;
    let mode: "ok" | "http" | "throw" | "malformed" = "ok";
    const source = tracked(() => {
      if (mode === "malformed") return { unexpected: true };
      return [{ score: 100 }, { score: 110 }];
    });
    const fetch: QubicPolicyFetch = async (input, init) => {
      if (mode === "throw") throw new Error("ranking unavailable");
      if (mode === "http") return response({}, false);
      return await source.fetch(input, init);
    };
    const policy = new QubicPolicy({
      cutoffUrl: "https://rank.test/computors",
      seats: 2,
      now: () => now,
      fetch,
    });

    await expect(policy.cutoff()).resolves.toBe(110);

    mode = "throw";
    now = 600_000;
    await expect(policy.cutoff()).resolves.toBe(110);

    mode = "malformed";
    now = 1_200_000;
    await expect(policy.cutoff()).resolves.toBe(110);

    mode = "http";
    now = 1_800_000;
    await expect(policy.cutoff()).resolves.toBe(110);

    mode = "ok";
    now = 2_400_000;
    await expect(policy.cutoff()).resolves.toBe(110);
  });

  it("stays unranked without a cutoff endpoint", async () => {
    let called = false;
    const policy = new QubicPolicy({
      fetch: async () => {
        called = true;
        return response([]);
      },
    });
    await expect(policy.cutoff()).resolves.toBeNull();
    await expect(policy.refreshCutoff()).resolves.toBeNull();
    expect(called).toBe(false);
    expect(policy.priority(view({ bestError: 10 }))).toBe(1);
  });
});

describe("qubic policy priority", () => {
  async function ranked(): Promise<QubicPolicy> {
    const policy = new QubicPolicy({
      cutoffUrl: "https://rank.test/computors",
      seats: 2,
      fetch: async () => response([{ score: 1000 }, { score: 1100 }, { score: 1200 }]),
    });
    await policy.cutoff();
    return policy;
  }

  it("boosts identities at risk of losing the last seat, then candidates in reach", async () => {
    const policy = await ranked();
    expect(policy.priority(view({ bestError: 1150 }))).toBe(3);
    expect(policy.priority(view({ bestError: 1200 }))).toBe(3);
    expect(policy.priority(view({ bestError: 1201 }))).toBe(2);
    expect(policy.priority(view({ bestError: 1250 }))).toBe(2);
    expect(policy.priority(view({ bestError: 1251 }))).toBe(1);
  });

  it("preserves the view's allocation class and handles missing values", async () => {
    const policy = await ranked();
    expect(policy.priority(view({ bestError: 1150, priority: 4 }))).toBe(6);
    expect(policy.priority(view({ bestError: null, priority: 4 }))).toBe(4);
    expect(policy.priority(view({ bestError: 1150 }))).toBe(3);
  });
});

describe("qubic policy fresh start", () => {
  it("picks the lowest error within the margin that no line already uses", () => {
    const policy = new QubicPolicy({ freshMargin: 50 });
    const candidates = [
      { id: "a", error: 120, depth: 1 },
      { id: "b", error: 100, depth: 2 },
      { id: "c", error: 90, depth: 0 },
      { id: "far", error: 151, depth: 9 },
    ];
    expect(policy.freshStart(view({ bestError: 100, lineStarts: ["c"] }), candidates)).toBe("b");
  });

  it("prefers the deeper node on equal error and refuses without a best", () => {
    const policy = new QubicPolicy();
    const candidates = [
      { id: "shallow", error: 100, depth: 1 },
      { id: "deep", error: 100, depth: 7 },
    ];
    expect(policy.freshStart(view({ bestError: 100 }), candidates)).toBe("deep");
    expect(policy.freshStart(view({ bestError: null }), candidates)).toBeNull();
  });
});
