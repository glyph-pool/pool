/**
 * Qubic decoupler, ported from the pool-engine prototype's
 * `qubic/methods.py:QubicDecoupler`.
 *
 * A network is *coupled* when its output neuron is inside the control neuron's
 * backward closure: anything that moves the output then also moves the emit
 * ticks. A *reader* is a core slot whose source is the output; rewiring readers
 * is what decouples the network.
 *
 * `designs` proposes improving single cuts: one reader rewired to a neuron
 * already in the closure, so the closure cannot grow back into the output.
 * Designs that leave the fewest readers come first, then the lowest error. When
 * no single cut improves and only one reader is left, it also proposes ordered
 * cut+compensation pairs: the cut network is decoupled, so its best improving
 * readout rewire is found by the cached-core probe. A pair needs a two-change
 * walk, which is craft-worker work.
 *
 * Everything is injected: the shape reader is the caller's `ann.ts` structure,
 * scorer calls are exact probes, and nothing is scored locally or estimated.
 */
import type { Design } from "../engine/planner.ts";
import {
  type Awaitable,
  type QubicMove,
  type QubicMoveResult,
  type QubicProbeOptions,
  type QubicProbeRow,
  qubicRank,
} from "./planner.ts";

/** The network's position, as carried by a payload. */
export interface QubicDecouplerPayload {
  /** Canonical ANN hex. */
  ann: string;
  /** Core's last rating of this network. */
  err: number;
  shift: number;
}

/** The structure the decoupler needs: coupling, the core, and its readers. */
export interface QubicDecouplerShape {
  /** The output neuron is inside the control closure. */
  readonly coupled: boolean;
  /** The control neuron's backward closure. */
  readonly core: ReadonlySet<number>;
  /** Sorted core slots whose source is the output. */
  readonly readers: readonly number[];
  /** The graded output neuron; a cut never targets it. */
  readonly output: number;
}

export type QubicDecouplerShapeReader = (ann: string) => QubicDecouplerShape;

/**
 * The two scorer commands decoupling needs, with the same shape as the
 * planner's scorer so one adapter can serve both. `task` is the epoch/anchor
 * context the adapter needs and is opaque here.
 */
export interface QubicDecouplerScorer<TTask> {
  /** Score every rewire of `slots` (`"cone"` = the readout cone). */
  probe(
    task: TTask,
    ann: string,
    shift: number,
    slots: "cone" | readonly number[],
    options?: QubicProbeOptions,
  ): Awaitable<readonly QubicProbeRow[]>;
  /** Apply moves on core and return the replayed child. */
  moves(
    task: TTask,
    ann: string,
    shift: number,
    moves: readonly QubicMove[],
  ): Awaitable<QubicMoveResult>;
}

export interface QubicDecouplerOptions<TTask> {
  scorer: QubicDecouplerScorer<TTask>;
  /** Where coupling, core and readers come from (the epoch's control/output). */
  shape: QubicDecouplerShapeReader;
  /** Epoch/anchor context for scorer calls; a decoupler belongs to one task. */
  task: TTask;
  /** Cut candidates tried for a compensation pair. Prototype default 3. */
  targetsPerSlot?: number;
  /** Whether to propose cut+compensation pairs. Prototype default true. */
  compensate?: boolean;
}

interface Cut {
  readonly rank: number;
  readonly slot: number;
  readonly target: number;
}

function byRank(a: Cut, b: Cut): number {
  return a.rank - b.rank || a.slot - b.slot || a.target - b.target;
}

export class QubicDecoupler<TTask> {
  readonly #scorer: QubicDecouplerScorer<TTask>;
  readonly #shape: QubicDecouplerShapeReader;
  readonly #task: TTask;
  readonly #targetsPerSlot: number;
  readonly #compensate: boolean;

  constructor(options: QubicDecouplerOptions<TTask>) {
    this.#scorer = options.scorer;
    this.#shape = options.shape;
    this.#task = options.task;
    this.#targetsPerSlot = options.targetsPerSlot ?? 3;
    this.#compensate = options.compensate ?? true;
    if (!Number.isInteger(this.#targetsPerSlot) || this.#targetsPerSlot < 1) {
      throw new TypeError("targetsPerSlot must be a positive integer");
    }
  }

  /** `"coupled"` when the output is in the control closure. */
  state(payload: QubicDecouplerPayload): "coupled" | "decoupled" {
    return this.#shape(payload.ann).coupled ? "coupled" : "decoupled";
  }

  /**
   * Decoupling designs, best first: improving single cuts ordered by readers
   * left and then error, or cut+compensation pairs when no single cut improves
   * and one reader is left.
   */
  async designs(payload: QubicDecouplerPayload, limit: number): Promise<Design[]> {
    const want = Math.floor(limit);
    if (!(want > 0)) return [];
    const current = this.#shape(payload.ann);
    if (!current.coupled || current.readers.length === 0) return [];

    const base = qubicRank(payload.err, payload.shift);
    const rows = await this.#scorer.probe(this.#task, payload.ann, payload.shift, current.readers);
    const cuts: Cut[] = rows
      .filter((row) => current.core.has(row.target) && row.target !== current.output)
      .map((row) => ({
        rank: qubicRank(row.error, row.shift),
        slot: row.slot,
        target: row.target,
      }))
      .sort(byRank);

    const left = current.readers.length - 1;
    const note = `readers ${current.readers.length}->${left}`;
    const designs: Design[] = cuts
      .filter((cut) => cut.rank < base)
      .map((cut) => ({
        kind: "cut",
        moves: [[cut.slot, cut.target]] satisfies QubicMove[],
        predictedError: cut.rank,
        note,
      }));

    if (designs.length === 0 && left === 0 && this.#compensate) {
      for (const cut of cuts.slice(0, this.#targetsPerSlot)) {
        const move: QubicMove = [cut.slot, cut.target];
        const applied = await this.#scorer.moves(this.#task, payload.ann, payload.shift, [move]);
        // The cut network is decoupled, so its readout can be scored on the
        // cached core: the best improving rewire is the compensation.
        const compensation = await this.#scorer.probe(
          this.#task,
          applied.ann,
          payload.shift,
          "cone",
          { readoutOnly: true },
        );
        const best = compensation
          .map((row) => ({
            rank: qubicRank(row.error, row.shift),
            slot: row.slot,
            target: row.target,
          }))
          .sort(byRank)[0];
        if (best === undefined || best.rank >= base) continue;
        const cost = qubicRank(applied.error, applied.shift) - base;
        designs.push({
          kind: "seq",
          moves: [
            [cut.slot, cut.target],
            [best.slot, best.target],
          ] satisfies QubicMove[],
          predictedError: best.rank,
          note: `cut costs ${cost >= 0 ? "+" : ""}${cost}, compensation recovers it`,
        });
      }
    }

    designs.sort(
      (a, b) =>
        (a.predictedError ?? Number.POSITIVE_INFINITY) -
          (b.predictedError ?? Number.POSITIVE_INFINITY) ||
        String(a.kind).localeCompare(String(b.kind)),
    );
    return designs.slice(0, want);
  }
}
