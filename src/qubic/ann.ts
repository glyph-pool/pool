/**
 * Qubic ant-network structure, ported from the pool-engine prototype's
 * `qubic/ann.py`.
 *
 * A network is `population * 34` bytes: `population * 3` little-endian u16
 * sources (neuron-major, slot `neuron * 3 + k`), then one start trit per
 * neuron, then 27 LUT trits per neuron. Every tick each neuron becomes
 * `lut[neuron * 27 + s0 + 3 * s1 + 9 * s2]` of its three sources' previous
 * states.
 *
 * One neuron is the control (an emit happens on every tick its state is not
 * 2) and one is the output (graded against the targets at each emit). Both are
 * fixed for the epoch by the mining seed; this module only reads the structure
 * they induce:
 *
 * - core: the control neuron's backward closure.
 * - coupled: the output is inside the core.
 * - readers: core slots whose source is the output. Rewiring all of them
 *   decouples the network.
 * - readout cone: the output's backward closure outside the core.
 * - free: neurons in neither, spare material a readout can grow into.
 */
import { bytesToHex, hexToBytes } from "../mining/hash.ts";

/** One wiring change: source slot `slot` gains `target` as its neuron. */
export type Move = readonly [slot: number, target: number];

export interface ShapeSummary {
  readonly coupled: boolean;
  readonly core: number;
  readonly cone: number;
  readonly readers: number;
  readonly free: number;
}

/** The structure the control and output neurons induce on a network. */
export class Shape {
  /** The control neuron's backward closure. */
  readonly core: Set<number>;
  /** The output's backward closure outside the core. */
  readonly cone: Set<number>;
  /** Sorted core slots whose source is the output. */
  readonly readers: number[];
  /** The output is inside the core, so moving it moves the emit ticks. */
  readonly coupled: boolean;
  /** Neurons in neither the core nor the cone. */
  readonly free: number;

  constructor(
    core: Set<number>,
    cone: Set<number>,
    readers: number[],
    coupled: boolean,
    free: number,
  ) {
    this.core = core;
    this.cone = cone;
    this.readers = readers;
    this.coupled = coupled;
    this.free = free;
  }

  summary(): ShapeSummary {
    return {
      coupled: this.coupled,
      core: this.core.size,
      cone: this.cone.size,
      readers: this.readers.length,
      free: this.free,
    };
  }
}

const BYTES_PER_NEURON = 34;
const SOURCES_PER_NEURON = 3;
const IDENTITY_BODY_CHARS = 56;
const IDENTITY_GROUP_CHARS = 14;
const IDENTITY_GROUPS = 4;
const UINT64_LIMIT = 1n << 64n;
const EMPTY_STOP: ReadonlySet<number> = new Set<number>();

/**
 * Decode a Qubic identity's public key: four 14-letter base-26 groups, least
 * significant group first, each an 8-byte little-endian value. Only the first
 * 56 characters enter the key; the trailing checksum is ignored, as in the
 * prototype.
 */
export function identityToPubkey(identity: string): string {
  const normalized = identity.trim().toUpperCase();
  const body = normalized.slice(0, IDENTITY_BODY_CHARS);
  if (body.length !== IDENTITY_BODY_CHARS || !/^[A-Z]+$/.test(body)) {
    throw new RangeError("not a Qubic identity");
  }
  const pubkey = new Uint8Array(32);
  for (let group = 0; group < IDENTITY_GROUPS; group += 1) {
    let value = 0n;
    for (let index = IDENTITY_GROUP_CHARS - 1; index >= 0; index -= 1) {
      const character = body.charCodeAt(group * IDENTITY_GROUP_CHARS + index) - 65;
      value = value * 26n + BigInt(character);
    }
    if (value >= UINT64_LIMIT) {
      throw new RangeError("Qubic identity fragment exceeds 64 bits");
    }
    for (let byte = 0; byte < 8; byte += 1) {
      pubkey[group * 8 + byte] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
  return bytesToHex(pubkey);
}

/** One network's canonical bytes. */
export class Net {
  readonly raw: Uint8Array;
  readonly population: number;

  constructor(raw: Uint8Array, population: number) {
    if (!Number.isInteger(population) || population < 0) {
      throw new RangeError("population must be a non-negative integer");
    }
    const expected = population * BYTES_PER_NEURON;
    if (raw.length !== expected) {
      throw new RangeError(`network is ${raw.length} bytes, want ${expected}`);
    }
    this.raw = new Uint8Array(raw);
    this.population = population;
  }

  static fromHex(hex: string, population: number): Net {
    return new Net(hexToBytes(hex), population);
  }

  /** Canonical lowercase hex of the bytes. */
  hex(): string {
    return bytesToHex(this.raw);
  }

  /** Sources, neuron-major: slot `neuron * 3 + k` is `sources()[neuron * 3 + k]`. */
  sources(): number[] {
    const slots = this.population * SOURCES_PER_NEURON;
    const sources = new Array<number>(slots);
    for (let slot = 0; slot < slots; slot += 1) {
      const low = this.raw[2 * slot] ?? 0;
      const high = this.raw[2 * slot + 1] ?? 0;
      sources[slot] = low | (high << 8);
    }
    return sources;
  }

  /** A copy with each `[slot, target]` rewired. */
  withMoves(moves: Iterable<Move>): Net {
    const bytes = this.raw.slice();
    const slots = this.population * SOURCES_PER_NEURON;
    for (const [slot, target] of moves) {
      if (!Number.isInteger(slot) || slot < 0 || slot >= slots) {
        throw new RangeError(`move slot ${slot} is outside 0..${slots - 1}`);
      }
      if (!Number.isInteger(target) || target < 0 || target > 0xffff) {
        throw new RangeError(`move target ${target} is not a 16-bit source`);
      }
      bytes[2 * slot] = target & 0xff;
      bytes[2 * slot + 1] = (target >> 8) & 0xff;
    }
    return new Net(bytes, this.population);
  }
}

/**
 * Every neuron reachable backwards from `start`, following each neuron's
 * three sources. `stop` neurons are not entered.
 */
export function closure(
  sources: readonly number[],
  start: number,
  stop: ReadonlySet<number> = EMPTY_STOP,
): Set<number> {
  const seen = new Set<number>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const neuron = stack.pop() as number;
    for (let k = 0; k < SOURCES_PER_NEURON; k += 1) {
      const source = sources[neuron * SOURCES_PER_NEURON + k];
      if (source === undefined) {
        throw new RangeError(`neuron ${neuron} is outside the source table`);
      }
      if (!seen.has(source) && !stop.has(source)) {
        seen.add(source);
        stack.push(source);
      }
    }
  }
  return seen;
}

/** The structure induced by `control` and `output` on `net`. */
export function shape(net: Net, control: number, output: number): Shape {
  const sources = net.sources();
  const core = closure(sources, control);

  const readers: number[] = [];
  for (const neuron of core) {
    for (let k = 0; k < SOURCES_PER_NEURON; k += 1) {
      const slot = neuron * SOURCES_PER_NEURON + k;
      if (sources[slot] === output) {
        readers.push(slot);
      }
    }
  }
  readers.sort((a, b) => a - b);

  const cone = closure(sources, output, core);
  for (const neuron of core) {
    cone.delete(neuron);
  }

  const coupled = core.has(output);
  const free = net.population - core.size - cone.size;
  return new Shape(core, cone, readers, coupled, free);
}
