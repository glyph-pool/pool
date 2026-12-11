import { describe, expect, it, vi } from "vitest";
import type { Design } from "../engine/planner.ts";
import {
  QubicDecoupler,
  type QubicDecouplerPayload,
  type QubicDecouplerScorer,
  type QubicDecouplerShape,
} from "./decoupler.ts";
import type { QubicMove } from "./planner.ts";

/** A network whose neuron `n` sources `sources[n]`; start/LUT trits stay zero. */
function networkHex(population: number, sources: readonly (readonly number[])[]): string {
  const raw = new Uint8Array(population * 34);
  for (let neuron = 0; neuron < population; neuron += 1) {
    const triple = sources[neuron] ?? [neuron, neuron, neuron];
    for (let k = 0; k < 3; k += 1) {
      const slot = neuron * 3 + k;
      const target = triple[k] ?? neuron;
      raw[2 * slot] = target & 0xff;
      raw[2 * slot + 1] = (target >> 8) & 0xff;
    }
  }
  return Buffer.from(raw).toString("hex");
}

function sourcesOf(ann: string): number[] {
  const raw = Buffer.from(ann, "hex");
  const population = raw.length / 34;
  const sources: number[] = [];
  for (let slot = 0; slot < population * 3; slot += 1) {
    sources.push(raw[2 * slot]! | (raw[2 * slot + 1]! << 8));
  }
  return sources;
}

function closure(sources: readonly number[], start: number): Set<number> {
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length > 0) {
    const neuron = stack.pop()!;
    for (let k = 0; k < 3; k += 1) {
      const source = sources[neuron * 3 + k]!;
      if (!seen.has(source)) {
        seen.add(source);
        stack.push(source);
      }
    }
  }
  return seen;
}

/** Mirrors the prototype's `shape()`; the decoupler only consumes the result. */
function shapeOf(ann: string, control: number, output: number): QubicDecouplerShape {
  const sources = sourcesOf(ann);
  const core = closure(sources, control);
  const readers: number[] = [];
  for (const neuron of core) {
    for (let k = 0; k < 3; k += 1) {
      const slot = neuron * 3 + k;
      if (sources[slot] === output) readers.push(slot);
    }
  }
  readers.sort((a, b) => a - b);
  return { coupled: core.has(output), core, readers, output };
}

function withMoves(ann: string, moves: readonly QubicMove[]): string {
  const raw = Buffer.from(ann, "hex");
  for (const [slot, target] of moves) {
    raw[2 * slot] = target & 0xff;
    raw[2 * slot + 1] = (target >> 8) & 0xff;
  }
  return raw.toString("hex");
}

// Control 0 reads the output 1 directly (one reader), plus core neuron 2.
const oneReader = networkHex(5, [
  [1, 2, 2],
  [3, 4, 3],
  [2, 2, 2],
]);
// Control 0 reads the output twice (slots 0 and 1); neuron 5 is outside the core.
const twoReaders = networkHex(6, [
  [1, 1, 2],
  [3, 4, 3],
  [2, 2, 2],
]);
const decoupled = networkHex(5, [
  [2, 2, 2],
  [3, 4, 3],
  [2, 2, 2],
]);

const TASK = "epoch-1";
/** Every test network uses control 0 and output 1, as the epoch hook would. */
const shape = (ann: string) => shapeOf(ann, 0, 1);

function payload(ann: string, err: number, shift = 0): QubicDecouplerPayload {
  return { ann, err, shift };
}

function noMoves(): QubicDecouplerScorer<string>["moves"] {
  return vi.fn(async () => {
    throw new Error("moves must not be called");
  });
}

describe("qubic decoupler", () => {
  it("classifies coupled and decoupled networks from the control closure", () => {
    const decoupler = new QubicDecoupler({
      scorer: { probe: vi.fn(), moves: noMoves() },
      shape,
      task: TASK,
    });
    expect(decoupler.state(payload(twoReaders, 1000))).toBe("coupled");
    expect(decoupler.state(payload(decoupled, 1000))).toBe("decoupled");
    expect(decoupler.state(payload(withMoves(oneReader, [[0, 2]]), 1000))).toBe("decoupled");
  });

  it("probes every reader and returns improving cuts best first", async () => {
    const probe = vi.fn<QubicDecouplerScorer<string>["probe"]>(async () => [
      { slot: 0, target: 0, error: 900, shift: 0 },
      { slot: 0, target: 1, error: 1, shift: 0 }, // the output is never a target
      { slot: 0, target: 5, error: 1, shift: 0 }, // outside the closure
      { slot: 0, target: 2, error: 950, shift: 0 },
      { slot: 0, target: 3, error: 1200, shift: 0 }, // worse than the parent
      { slot: 1, target: 2, error: 700, shift: 1 },
      { slot: 1, target: 4, error: 800, shift: 0 },
    ]);
    const moves = noMoves();
    const decoupler = new QubicDecoupler({
      scorer: { probe, moves },
      shape,
      task: TASK,
    });

    const designs = await decoupler.designs(payload(twoReaders, 1000), 10);

    expect(probe).toHaveBeenCalledWith(TASK, twoReaders, 0, [0, 1]);
    expect(moves).not.toHaveBeenCalled();
    expect(designs.map((design) => design.moves)).toEqual([[[1, 2]], [[1, 4]], [[0, 0]], [[0, 2]]]);
    expect(designs.map((design) => design.predictedError)).toEqual([-99_300, 800, 900, 950]);
    for (const design of designs) {
      expect(design.kind).toBe("cut");
      expect(design.note).toBe("readers 2->1");
    }
  });

  it("returns designs best first and honours the limit", async () => {
    const probe = vi.fn<QubicDecouplerScorer<string>["probe"]>(async () => [
      { slot: 0, target: 2, error: 700, shift: 0 },
      { slot: 1, target: 4, error: 600, shift: 0 },
      { slot: 1, target: 2, error: 800, shift: 0 },
    ]);
    const decoupler = new QubicDecoupler({
      scorer: { probe, moves: noMoves() },
      shape,
      task: TASK,
    });
    expect(await decoupler.designs(payload(twoReaders, 1000), 2)).toMatchObject([
      { moves: [[1, 4]], predictedError: 600 },
      { moves: [[0, 2]], predictedError: 700 },
    ]);
  });

  it("proposes nothing when the network is already decoupled", async () => {
    const probe = vi.fn<QubicDecouplerScorer<string>["probe"]>(async () => []);
    const decoupler = new QubicDecoupler({
      scorer: { probe, moves: noMoves() },
      shape,
      task: TASK,
    });
    expect(await decoupler.designs(payload(decoupled, 1000), 4)).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("probes nothing for a non-positive limit", async () => {
    const probe = vi.fn<QubicDecouplerScorer<string>["probe"]>(async () => []);
    const decoupler = new QubicDecoupler({
      scorer: { probe, moves: noMoves() },
      shape,
      task: TASK,
    });
    expect(await decoupler.designs(payload(twoReaders, 1000), 0)).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("pairs the only reader cut with its best readout compensation", async () => {
    const probe = vi.fn<QubicDecouplerScorer<string>["probe"]>(
      async (_task, _ann, _shift, slots) => {
        if (slots === "cone") {
          return [
            { slot: 9, target: 0, error: 500, shift: 0 },
            { slot: 9, target: 1, error: 600, shift: 0 },
          ];
        }
        return [
          { slot: 0, target: 2, error: 1200, shift: 0 }, // the cut costs error
          { slot: 0, target: 1, error: 1, shift: 0 }, // but never targets the output
        ];
      },
    );
    const moves = vi.fn<QubicDecouplerScorer<string>["moves"]>(
      async (_task, ann, _shift, requested) => ({
        ann: withMoves(ann, requested),
        shift: 0,
        error: 1100,
      }),
    );
    const decoupler = new QubicDecoupler({
      scorer: { probe, moves },
      shape,
      task: TASK,
    });

    const designs = await decoupler.designs(payload(oneReader, 1000), 4);

    expect(moves).toHaveBeenCalledTimes(1);
    expect(moves).toHaveBeenCalledWith(TASK, oneReader, 0, [[0, 2]]);
    const cutAnn = withMoves(oneReader, [[0, 2]]);
    expect(probe).toHaveBeenNthCalledWith(2, TASK, cutAnn, 0, "cone", {
      readoutOnly: true,
    });
    expect(designs).toEqual<Design[]>([
      {
        kind: "seq",
        moves: [
          [0, 2],
          [9, 0],
        ],
        predictedError: 500,
        note: "cut costs +100, compensation recovers it",
      },
    ]);
  });

  it("skips pairs when compensation is disabled or does not beat the parent", async () => {
    const probe = vi.fn<QubicDecouplerScorer<string>["probe"]>(
      async (_task, _ann, _shift, slots) => {
        if (slots === "cone") return [{ slot: 9, target: 0, error: 1500, shift: 0 }];
        return [{ slot: 0, target: 2, error: 1200, shift: 0 }];
      },
    );
    const moves = vi.fn<QubicDecouplerScorer<string>["moves"]>(
      async (_task, ann, _shift, requested) => ({
        ann: withMoves(ann, requested),
        shift: 0,
        error: 1100,
      }),
    );

    const off = new QubicDecoupler({
      scorer: { probe, moves },
      shape,
      task: TASK,
      compensate: false,
    });
    expect(await off.designs(payload(oneReader, 1000), 4)).toEqual([]);
    expect(moves).not.toHaveBeenCalled();

    const unrecovered = new QubicDecoupler({
      scorer: { probe, moves },
      shape,
      task: TASK,
    });
    expect(await unrecovered.designs(payload(oneReader, 1000), 4)).toEqual([]);
  });

  it("tries only targetsPerSlot cuts for compensation", async () => {
    const probe = vi.fn<QubicDecouplerScorer<string>["probe"]>(
      async (_task, _ann, _shift, slots) => {
        if (slots === "cone") return [{ slot: 9, target: 0, error: 10, shift: 0 }];
        return [
          { slot: 0, target: 2, error: 1200, shift: 0 },
          { slot: 0, target: 3, error: 1300, shift: 0 },
          { slot: 0, target: 4, error: 1400, shift: 0 },
        ];
      },
    );
    const moves = vi.fn<QubicDecouplerScorer<string>["moves"]>(
      async (_task, ann, _shift, requested) => ({
        ann: withMoves(ann, requested),
        shift: 0,
        error: 1100,
      }),
    );
    const decoupler = new QubicDecoupler({
      scorer: { probe, moves },
      shape,
      task: TASK,
      targetsPerSlot: 2,
    });

    const designs = await decoupler.designs(payload(oneReader, 1000), 10);
    expect(moves).toHaveBeenCalledTimes(2);
    // Two cut networks produce equal compensation scores; both designs are kept.
    expect(designs).toHaveLength(2);
    expect(designs.map((design) => design.moves)).toEqual([
      [
        [0, 2],
        [9, 0],
      ],
      [
        [0, 3],
        [9, 0],
      ],
    ]);
  });

  it("rejects a non-positive targetsPerSlot", () => {
    expect(
      () =>
        new QubicDecoupler({
          scorer: { probe: vi.fn(), moves: noMoves() },
          shape,
          task: TASK,
          targetsPerSlot: 0,
        }),
    ).toThrow(TypeError);
  });
});
