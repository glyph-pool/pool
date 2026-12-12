import { rank } from "./ann.ts";
import type {
  DescentDesign,
  DescentParent,
  DescentScorer,
  DescentShape,
  DescentTask,
} from "./types.ts";

const OPERATION_DEADLINE_MS = 30_000;
/** Probe is a full walk per move on the HTTP scorer; keep one request bounded. */
const MAX_PROBE_MOVES = 512;
const PROBE_BATCH = 64;
const MAX_PROBE_BATCHES = 8;
const TARGETS_PER_SLOT = 128;
const READOUT_SLOTS = 16;

function sample<T>(values: readonly T[], count: number): T[] {
  if (values.length <= count) return [...values];
  const copy = [...values];
  for (let index = 0; index < count; index += 1) {
    const pick = index + Math.floor(Math.random() * (copy.length - index));
    const value = copy[pick] as T;
    copy[pick] = copy[index] as T;
    copy[index] = value;
  }
  return copy.slice(0, count);
}

function bestPerSlot(
  rows: readonly { slot: number; target: number; error: number; shift: number }[],
  parentRank: number,
) {
  const best = new Map<
    number,
    { slot: number; target: number; error: number; shift: number; rank: number }
  >();
  for (const row of rows) {
    const rowRank = rank(row.error, row.shift);
    if (rowRank >= parentRank) continue;
    const current = best.get(row.slot);
    if (current === undefined || rowRank < current.rank) {
      best.set(row.slot, { ...row, rank: rowRank });
    }
  }
  return [...best.values()].sort((left, right) => left.rank - right.rank);
}

/**
 * Propose single-step designs for one parent network. A coupled network only
 * accepts cuts whose target is already inside the control closure, so the
 * closure cannot grow back into the output. A decoupled network can rewire any
 * readout-cone slot toward a lower error.
 */
/** Root cutset: rewire up to three readers in the first steps of an L=10 walk. */
export function proposeRootDesign(shape: DescentShape): DescentDesign | null {
  if (!shape.coupled || shape.readerSlots.length === 0) return null;
  const slots = shape.readerSlots.slice(0, 3);
  return {
    kind: "cutset",
    moves: slots.map((slot) => ({ slot, target: 0 })),
    predictedError: 0,
    predictedShift: 0,
    note: `root cut ${shape.readers}->${shape.readers - slots.length}`,
  };
}

export async function proposeDesigns(
  scorer: DescentScorer,
  task: DescentTask,
  parent: DescentParent,
  shape: DescentShape,
  limit: number,
): Promise<DescentDesign[]> {
  if (limit <= 0) return [];
  const parentRank = rank(parent.score, parent.shift);
  const options = { seed: task.miningSeed, deadlineMs: OPERATION_DEADLINE_MS };
  const base = {
    shiftLimit: task.shiftLimit,
    targets: task.targets,
    parent: { ann: parent.ann, shift: parent.shift },
  };

  if (shape.coupled) {
    if (shape.readerSlots.length === 0) return [];
    const targets = sample(
      [...shape.coreNeurons].filter((neuron) => neuron !== shape.output),
      TARGETS_PER_SLOT,
    );
    const moves = shape.readerSlots
      .flatMap((slot) => targets.map((target) => ({ slot, target })))
      .slice(0, MAX_PROBE_MOVES);
    if (moves.length === 0) return [];
    const designs: DescentDesign[] = [];
    for (let start = 0; start < moves.length; start += PROBE_BATCH) {
      if (designs.length >= limit) break;
      if (start > 0 && start / PROBE_BATCH >= MAX_PROBE_BATCHES) break;
      const rows = await scorer.probe(options, {
        ...base,
        moves: moves.slice(start, start + PROBE_BATCH),
      });
      for (const row of rows) {
        if (row.target === shape.output) continue;
        if (!shape.coreNeurons.has(row.target)) continue;
        if (rank(row.error, row.shift) >= parentRank) continue;
        designs.push({
          kind: "cut",
          moves: [{ slot: row.slot, target: row.target }],
          predictedError: row.error,
          predictedShift: row.shift,
          note: `readers ${shape.readers}->${shape.readers - 1}`,
        });
      }
    }
    designs.sort(
      (left, right) =>
        rank(left.predictedError, left.predictedShift) -
        rank(right.predictedError, right.predictedShift),
    );
    return designs.slice(0, limit);
  }

  const coneSlots = [...shape.coneNeurons].flatMap((neuron) => [
    neuron * 3,
    neuron * 3 + 1,
    neuron * 3 + 2,
  ]);
  const slots = sample(coneSlots, READOUT_SLOTS);
  const targets = sample(
    Array.from({ length: 1_024 }, (_, index) => index),
    TARGETS_PER_SLOT,
  );
  const moves = slots
    .flatMap((slot) => targets.map((target) => ({ slot, target })))
    .slice(0, MAX_PROBE_MOVES);
  if (moves.length === 0) return [];
  const rows = await scorer.probe(options, { ...base, moves, readoutOnly: true });
  return bestPerSlot(rows, parentRank)
    .slice(0, limit)
    .map((row) => ({
      kind: "move",
      moves: [{ slot: row.slot, target: row.target }],
      predictedError: row.error,
      predictedShift: row.shift,
      note: `readout slot ${row.slot}`,
    }));
}
