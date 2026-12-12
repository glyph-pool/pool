import type { DescentShape, ScorerMove } from "./types.ts";

/** Neurons in a bpp9000 network. */
export const NETWORK_POPULATION = 1024;
/** Each neuron stores three u16 sources, one start trit and 27 LUT trits. */
export const NEURON_BYTES = 34;
export const NETWORK_BYTES = NETWORK_POPULATION * NEURON_BYTES;
export const SLOTS = NETWORK_POPULATION * 3;
/** A higher rank is better: one shift outweighs any error difference. */
const SHIFT_WEIGHT = 100_000;

function assertAnn(ann: Uint8Array): void {
  if (ann.byteLength !== NETWORK_BYTES) {
    throw new RangeError(`ann must be ${NETWORK_BYTES} bytes, got ${ann.byteLength}`);
  }
}

function assertNeuron(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value >= NETWORK_POPULATION) {
    throw new RangeError(`${name} must be a neuron id in 0..${NETWORK_POPULATION - 1}`);
  }
}

/** Little-endian u16 source of a neuron input slot. */
export function sourceAt(ann: Uint8Array, slot: number): number {
  const offset = slot * 2;
  return (ann[offset] ?? 0) | ((ann[offset + 1] ?? 0) << 8);
}

function closure(ann: Uint8Array, start: number, stop: ReadonlySet<number>): Set<number> {
  const seen = new Set<number>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const neuron = stack.pop() as number;
    for (let k = 0; k < 3; k += 1) {
      const source = sourceAt(ann, neuron * 3 + k);
      if (seen.has(source) || stop.has(source)) continue;
      seen.add(source);
      stack.push(source);
    }
  }
  return seen;
}

/**
 * Structure the descent methods read from one network: the control's backward
 * closure, the output's readout cone outside it, the core slots that read the
 * output (rewiring all of them decouples the network), and whether the output
 * already sits inside the control closure.
 */
export function shapeAnn(ann: Uint8Array, control: number, output: number): DescentShape {
  assertAnn(ann);
  assertNeuron(control, "control");
  assertNeuron(output, "output");

  const coreNeurons = closure(ann, control, new Set<number>());
  const coneNeurons = closure(ann, output, coreNeurons);
  for (const neuron of coreNeurons) coneNeurons.delete(neuron);

  const readerSlots: number[] = [];
  for (const neuron of coreNeurons) {
    for (let k = 0; k < 3; k += 1) {
      const slot = neuron * 3 + k;
      if (sourceAt(ann, slot) === output) readerSlots.push(slot);
    }
  }
  readerSlots.sort((left, right) => left - right);

  const coupled = coreNeurons.has(output);
  const free = NETWORK_POPULATION - coreNeurons.size - coneNeurons.size;
  return {
    control,
    output,
    core: coreNeurons.size,
    cone: coneNeurons.size,
    readers: readerSlots.length,
    coupled,
    free,
    readerSlots,
    coreNeurons,
    coneNeurons,
  };
}

/** A copy of `ann` with each move's slot rewired to its target. */
export function withMoves(ann: Uint8Array, moves: readonly ScorerMove[]): Uint8Array {
  assertAnn(ann);
  const next = ann.slice();
  for (const move of moves) {
    if (!Number.isInteger(move.slot) || move.slot < 0 || move.slot >= SLOTS) {
      throw new RangeError(`move slot must be in 0..${SLOTS - 1}`);
    }
    assertNeuron(move.target, "move target");
    const offset = move.slot * 2;
    next[offset] = move.target & 0xff;
    next[offset + 1] = (move.target >> 8) & 0xff;
  }
  return next;
}

/** The reference descent rank: a higher shift always beats a lower error. */
export function rank(error: number, shift: number): number {
  return error - SHIFT_WEIGHT * shift;
}
