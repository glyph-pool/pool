import { describe, expect, it, vi } from "vitest";
import {
  type CraftHit,
  type CraftParams,
  type CraftQuery,
  type CraftScorer,
  craftSpec,
  QubicCrafter,
  seedOf,
  walkShape,
} from "./crafter.ts";

const OPTIONS = { want: 3, chunkTries: 500, earlySteps: 5, cutK: 40, threads: 4 };

const PARAMS: CraftParams = {
  seed: "aa",
  pub: "bb",
  targets: "0101",
  shiftLimit: 7,
  salt: "1234",
};

function mockScorer(batches: readonly (readonly CraftHit[])[]) {
  const calls: CraftQuery[] = [];
  const craft = vi.fn<CraftScorer["craft"]>(async (query) => {
    calls.push(query);
    return batches[calls.length - 1] ?? [];
  });
  return { scorer: { craft } satisfies CraftScorer, calls, craft };
}

function at(ticks: readonly number[]): () => number {
  let index = 0;
  return () => ticks[Math.min(index++, ticks.length - 1)] ?? 0;
}

describe("qubic craft specs", () => {
  it("turns a single move or cut into an L=1 seq spec with no explore step", () => {
    for (const kind of ["move", "cut"]) {
      expect(craftSpec({ kind, moves: [[7, 9]] })).toEqual({
        L: 1,
        K: 0,
        spec: "seq:1000:0:7:9",
      });
    }
  });

  it("requires exactly one move for a move or cut", () => {
    expect(craftSpec({ kind: "move", moves: [] })).toBeNull();
    expect(
      craftSpec({
        kind: "cut",
        moves: [
          [1, 2],
          [3, 4],
        ],
      }),
    ).toBeNull();
  });

  it("builds an ordered seq spec with the configured early steps", () => {
    expect(
      craftSpec(
        {
          kind: "seq",
          moves: [
            [1, 2],
            [3, 4],
          ],
        },
        { earlySteps: 8, cutK: 36 },
      ),
    ).toEqual({ L: 1, K: 0, spec: "seq:1000:8:1:2,3:4" });
  });

  it("spends one cut step for up to two slots, two for three, four beyond", () => {
    const spec = (moves: number[][]) =>
      craftSpec({ kind: "cutset", moves }, { earlySteps: 5, cutK: 40 });
    expect(
      spec([
        [5, 0],
        [6, 0],
      ]),
    ).toEqual({ L: 10, K: 40, spec: "cut:1:5,6" });
    expect(
      spec([
        [5, 0],
        [6, 0],
        [7, 0],
      ]),
    ).toEqual({ L: 10, K: 40, spec: "cut:2:5,6,7" });
    expect(
      spec([
        [5, 0],
        [6, 0],
        [7, 0],
        [8, 0],
      ]),
    ).toEqual({
      L: 10,
      K: 40,
      spec: "cut:4:5,6,7,8",
    });
  });

  it("keeps a cutset walk at least as long as its cut steps", () => {
    expect(
      craftSpec(
        {
          kind: "cutset",
          moves: [
            [1, 0],
            [2, 0],
            [3, 0],
            [4, 0],
          ],
        },
        { earlySteps: 8, cutK: 2 },
      ),
    ).toEqual({ L: 10, K: 4, spec: "cut:4:1,2,3,4" });
  });

  it("returns no operation for an unknown kind or an empty design", () => {
    expect(craftSpec({ kind: "rewire", moves: [[1, 2]] })).toBeNull();
    expect(craftSpec({ kind: "seq", moves: [] })).toBeNull();
    expect(craftSpec({ kind: "cutset", moves: [] })).toBeNull();
  });

  it("rejects malformed moves", () => {
    expect(() => craftSpec({ kind: "move", moves: [[1]] })).toThrow(TypeError);
    expect(() => craftSpec({ kind: "move", moves: [["1", 2]] })).toThrow(TypeError);
  });
});

describe("qubic seed packing", () => {
  it("packs L << 52 | K << 44 | counter", () => {
    expect(seedOf(1, 0, 42)).toBe((1n << 52n) | 42n);
    expect(seedOf(10, 36, 0x1234)).toBe((10n << 52n) | (36n << 44n) | 0x1234n);
    expect(walkShape(seedOf(10, 36, 0x1234))).toEqual({ L: 10, K: 36, counter: 0x1234 });
  });

  it("round-trips the full counter range", () => {
    const counter = (1n << 44n) - 1n;
    expect(walkShape(seedOf(0, 0, counter))).toEqual({ L: 0, K: 0, counter: Number(counter) });
  });

  it("rejects values outside the seed fields", () => {
    expect(() => seedOf(16, 0, 0)).toThrow(RangeError);
    expect(() => seedOf(1, 256, 0)).toThrow(RangeError);
    expect(() => seedOf(1, 0, 1n << 44n)).toThrow(RangeError);
    expect(() => seedOf(1, 0, -1)).toThrow(RangeError);
    expect(() => walkShape(-1)).toThrow(RangeError);
  });
});

describe("qubic crafter", () => {
  it("packs only the scorer's hits and forwards the task and query", async () => {
    const { scorer, calls } = mockScorer([[{ counter: 100, k: 0 }]]);
    const crafter = new QubicCrafter(scorer, { ...OPTIONS, want: 1 }, () => 0);

    const seeds = await crafter.craft(
      { ann: "dead" },
      { kind: "cut", moves: [[7, 9]] },
      PARAMS,
      1_000,
    );

    expect(seeds).toEqual([seedOf(1, 0, 100)]);
    expect(calls).toEqual([
      {
        task: { seed: "aa", pub: "bb", targets: "0101", shiftLimit: 7 },
        ann: "dead",
        L: 1,
        K: 0,
        spec: "seq:1000:0:7:9",
        salt: "1234",
        want: 1,
        maxTries: 500,
        threads: 4,
      },
    ]);
  });

  it("asks for the remaining hits until want is reached", async () => {
    const { scorer, calls } = mockScorer([
      [
        { counter: 1, k: 3 },
        { counter: 2, k: 4 },
      ],
      [{ counter: 3, k: 5 }],
    ]);
    const crafter = new QubicCrafter(scorer, OPTIONS, () => 0);

    const seeds = await crafter.craft(
      { ann: "aa" },
      { kind: "move", moves: [[0, 1]] },
      PARAMS,
      1_000,
    );

    expect(seeds).toEqual([seedOf(1, 3, 1), seedOf(1, 4, 2), seedOf(1, 5, 3)]);
    expect(calls.map((call) => call.want)).toEqual([3, 1]);
  });

  it("uses the cutset walk shape and slot list", async () => {
    const { scorer, calls } = mockScorer([[{ counter: 9, k: 36 }]]);
    const crafter = new QubicCrafter(scorer, { ...OPTIONS, want: 1 }, () => 0);

    await crafter.craft(
      { ann: "aa" },
      {
        kind: "cutset",
        moves: [
          [5, 1],
          [6, 2],
          [7, 3],
        ],
      },
      PARAMS,
      1_000,
    );

    expect(calls[0]).toMatchObject({ L: 10, K: 40, spec: "cut:2:5,6,7" });
  });

  it("uses the seq early step and ordered move list", async () => {
    const { scorer, calls } = mockScorer([[{ counter: 9, k: 2 }]]);
    const crafter = new QubicCrafter(scorer, { ...OPTIONS, want: 1 }, () => 0);

    await crafter.craft(
      { ann: "aa" },
      {
        kind: "seq",
        moves: [
          [1, 2],
          [3, 4],
        ],
      },
      PARAMS,
      1_000,
    );

    expect(calls[0]).toMatchObject({ L: 1, K: 0, spec: "seq:1000:5:1:2,3:4" });
  });

  it("carries the anchor and shift limit when given", async () => {
    const { scorer, calls } = mockScorer([[{ counter: 1, k: 0 }]]);
    const crafter = new QubicCrafter(scorer, { ...OPTIONS, want: 1 }, () => 0);

    await crafter.craft(
      { ann: "aa" },
      { kind: "move", moves: [[0, 1]] },
      { ...PARAMS, anchor: null },
      1_000,
    );

    expect(calls[0]?.task).toEqual({
      seed: "aa",
      pub: "bb",
      targets: "0101",
      shiftLimit: 7,
      anchor: null,
    });
  });

  it("does not search past the time budget", async () => {
    const { scorer, calls } = mockScorer([[], [], []]);
    const crafter = new QubicCrafter(scorer, OPTIONS, at([0, 10, 10, 20]));

    const seeds = await crafter.craft({ ann: "aa" }, { kind: "move", moves: [[0, 1]] }, PARAMS, 15);

    expect(seeds).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("makes no scorer call with an exhausted budget", async () => {
    const { scorer, calls } = mockScorer([[{ counter: 1, k: 0 }]]);
    const crafter = new QubicCrafter(scorer, OPTIONS, () => 0);

    await expect(
      crafter.craft({ ann: "aa" }, { kind: "move", moves: [[0, 1]] }, PARAMS, 0),
    ).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("returns no seeds for a design it cannot craft", async () => {
    const { scorer, calls } = mockScorer([[{ counter: 1, k: 0 }]]);
    const crafter = new QubicCrafter(scorer, OPTIONS, () => 0);

    await expect(
      crafter.craft({ ann: "aa" }, { kind: "rewire", moves: [[0, 1]] }, PARAMS, 1_000),
    ).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
