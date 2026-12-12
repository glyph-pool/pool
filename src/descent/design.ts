import { rank } from "./ann.ts";
import type {
  DescentDesign,
  DescentParent,
  DescentScorer,
  DescentShape,
  DescentTask,
} from "./types.ts";

const OPERATION_DEADLINE_MS = 30_000;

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
    const rows = await scorer.probe(options, { ...base, slots: shape.readerSlots });
    const designs: DescentDesign[] = [];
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
    designs.sort(
      (left, right) =>
        rank(left.predictedError, left.predictedShift) -
        rank(right.predictedError, right.predictedShift),
    );
    return designs.slice(0, limit);
  }

  const rows = await scorer.probe(options, { ...base, cone: true, readoutOnly: true });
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
