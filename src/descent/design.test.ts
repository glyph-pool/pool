import { describe, expect, it, vi } from "vitest";
import { proposeDesigns } from "./design.ts";
import type { DescentScorer, DescentShape, DescentTask, ScorerProbeRow } from "./types.ts";

function task(): DescentTask {
  return {
    epoch: 123,
    anchorTick: 998,
    anchorDigest: new Uint8Array(32),
    miningSeed: new Uint8Array(32).fill(5),
    targets: new Uint8Array(8_762),
    shiftLimit: 2,
    maxMutations: 3,
    taskId: "glyph-task-v1:test",
    taskHash: new Uint8Array(32),
    threshold: 4_000n,
  };
}

function shape(overrides: Partial<DescentShape>): DescentShape {
  return {
    control: 10,
    output: 20,
    core: 7,
    cone: 0,
    readers: 2,
    coupled: true,
    free: 1_017,
    readerSlots: [30, 31],
    coreNeurons: new Set([10, 20, 5, 7]),
    coneNeurons: new Set(),
    ...overrides,
  };
}

const parent = {
  tick: 900,
  index: 2,
  score: 5_000,
  shift: 0,
  ann: new Uint8Array(34 * 1_024),
};

type ProbeOptions = Parameters<DescentScorer["probe"]>[0];
type ProbeInput = Parameters<DescentScorer["probe"]>[1];

function scorer(rows: readonly ScorerProbeRow[]) {
  const calls: { options: ProbeOptions; input: ProbeInput }[] = [];
  const probe = async (options: ProbeOptions, input: ProbeInput) => {
    calls.push({ options, input });
    return [...rows];
  };
  const fake = {
    annShape: vi.fn(),
    probe,
    moves: vi.fn(),
    craft: vi.fn(),
    score: vi.fn(),
  } as unknown as DescentScorer;
  return { fake, calls };
}

describe("proposeDesigns on a coupled network", () => {
  it("keeps improving cuts into the core and drops output or outside targets", async () => {
    const rows: ScorerProbeRow[] = [
      { slot: 30, target: 5, error: 4_000, shift: 0 },
      { slot: 30, target: 20, error: 1_000, shift: 0 },
      { slot: 31, target: 99, error: 1_000, shift: 0 },
      { slot: 31, target: 7, error: 6_000, shift: 0 },
      { slot: 31, target: 7, error: 9_000, shift: 1 },
    ];
    const { fake, calls } = scorer(rows);
    const current = task();
    const currentShape = shape({});

    const designs = await proposeDesigns(fake, current, parent, currentShape, 10);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toEqual({ seed: current.miningSeed, deadlineMs: 30_000 });
    expect(calls[0]?.input).toEqual({
      shiftLimit: 2,
      targets: current.targets,
      parent: { ann: parent.ann, shift: 0 },
      moves: expect.arrayContaining([
        { slot: 30, target: 5 },
        { slot: 31, target: 7 },
      ]),
    });
    expect(designs).toHaveLength(2);
    expect(designs[0]).toMatchObject({
      kind: "cut",
      moves: [{ slot: 31, target: 7 }],
      predictedError: 9_000,
      predictedShift: 1,
      note: "readers 2->1",
    });
    expect(designs[1]).toMatchObject({
      kind: "cut",
      moves: [{ slot: 30, target: 5 }],
      predictedError: 4_000,
      predictedShift: 0,
    });
  });

  it("returns nothing without reader slots", async () => {
    const { fake, calls } = scorer([]);
    const designs = await proposeDesigns(
      fake,
      task(),
      parent,
      shape({ readerSlots: [], readers: 0 }),
      10,
    );
    expect(designs).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("honours the limit", async () => {
    const { fake } = scorer([
      { slot: 30, target: 5, error: 4_000, shift: 0 },
      { slot: 31, target: 7, error: 3_000, shift: 0 },
    ]);
    const designs = await proposeDesigns(fake, task(), parent, shape({}), 1);
    expect(designs).toHaveLength(1);
    expect(designs[0]?.predictedError).toBe(3_000);
  });
});

describe("proposeDesigns on a decoupled network", () => {
  it("probes the readout cone and keeps the best improving row per slot", async () => {
    const rows: ScorerProbeRow[] = [
      { slot: 10, target: 1, error: 3_000, shift: 0 },
      { slot: 10, target: 2, error: 3_000, shift: 1 },
      { slot: 11, target: 3, error: 4_000, shift: 0 },
      { slot: 12, target: 4, error: 6_000, shift: 0 },
    ];
    const { fake, calls } = scorer(rows);
    const current = task();

    const designs = await proposeDesigns(
      fake,
      current,
      parent,
      shape({
        coupled: false,
        readerSlots: [],
        readers: 0,
        cone: 4,
        core: 4,
        coneNeurons: new Set([20, 4, 5, 6]),
      }),
      10,
    );

    expect(calls[0]?.input).toEqual({
      shiftLimit: 2,
      targets: current.targets,
      parent: { ann: parent.ann, shift: 0 },
      moves: expect.any(Array),
      readoutOnly: true,
    });
    expect(designs).toHaveLength(2);
    expect(designs[0]).toMatchObject({
      kind: "move",
      moves: [{ slot: 10, target: 2 }],
      predictedError: 3_000,
      predictedShift: 1,
    });
    expect(designs[1]).toMatchObject({
      kind: "move",
      moves: [{ slot: 11, target: 3 }],
    });
  });

  it("returns nothing when no row improves on the parent", async () => {
    const { fake } = scorer([
      { slot: 10, target: 1, error: 6_000, shift: 0 },
      { slot: 11, target: 2, error: 5_000, shift: 0 },
    ]);
    const designs = await proposeDesigns(
      fake,
      task(),
      parent,
      shape({
        coupled: false,
        readerSlots: [],
        readers: 0,
        coneNeurons: new Set([20, 4, 5, 6]),
      }),
      10,
    );
    expect(designs).toEqual([]);
  });

  it("returns nothing for a non-positive limit without probing", async () => {
    const { fake, calls } = scorer([]);
    const designs = await proposeDesigns(fake, task(), parent, shape({ coupled: false }), 0);
    expect(designs).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
