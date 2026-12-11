/**
 * Qubic readout planner, ported from the pool-engine prototype's
 * `qubic/methods.py:QubicPlanner`.
 *
 * A decoupled network has a fixed emit schedule, so only the output's readout
 * cone shapes the graded stream. Every single rewire of a cone slot can then be
 * scored exactly against the cached core trajectory (`cprobe`). The planner is a
 * beam over those rewires:
 *
 * - each expansion probes the whole cone and keeps the best improving target per
 *   slot, then the `width` best slots;
 * - every candidate is confirmed by core (`moves`), never by the probe alone;
 * - states are ranked by `error - 100000 * shift` (or by
 *   `rank - freeWeight * free` so a plan does not spend spare neurons a later
 *   readout will need);
 * - the beam stops when the best state has not improved for `patience` depths
 *   or the budget is spent.
 *
 * Rewiring a cone slot to a free neuron inserts it into the readout; the next
 * depth can rewire that neuron's inputs, so insert-then-shape plans come out of
 * single steps. A coupled network gets an empty plan: it must be decoupled
 * first.
 *
 * All scorer access is injected (the pool scores over HTTP, the miner natively);
 * this module neither fabricates scores nor opens sockets.
 */
import type { Design, Plan } from "../engine/planner.ts";

/** Anything an injected scorer may return; awaited transparently. */
export type Awaitable<T> = T | PromiseLike<T>;

/** The scorer's error sentinel: such a network never improves on anything. */
export const QUBIC_INF = 0xffff_ffff;
/** One shift is worth this much error, matching the scorer's ranking key. */
export const QUBIC_SHIFT_WEIGHT = 100_000;

/**
 * The network's position, as carried by a payload: `ann` is the canonical hex,
 * `err`/`shift` are core's last rating of it.
 */
export interface QubicPlannerPayload {
  ann: string;
  shift: number;
  err: number;
}

/** The structure the planner reads: coupling and spare neurons. */
export interface QubicPlannerShape {
  coupled: boolean;
  free: number;
}

export type QubicShapeReader = (ann: string) => Awaitable<QubicPlannerShape>;

/** One cprobe row: rewiring `slot` to `target` scores `error` at `shift`. */
export interface QubicProbeRow {
  slot: number;
  target: number;
  error: number;
  shift: number;
}

export interface QubicProbeOptions {
  /** Cached-core probe; the planner always asks for it. */
  readoutOnly?: boolean;
  threads?: number;
}

/** `[slot, target]`: one wiring change. */
export type QubicMove = readonly [slot: number, target: number];

/** Core's confirmed rating and child bytes for a move set. */
export interface QubicMoveResult {
  error: number;
  shift: number;
  ann: string;
}

/** One cprobe call: score every rewiring of `slots` (`"cone"` = the readout cone). */
export interface QubicProbeQuery<TTask> {
  /** Epoch/anchor context the adapter needs; the planner treats it as opaque. */
  task: TTask;
  ann: string;
  shift: number;
  slots: "cone" | readonly number[];
  readoutOnly?: boolean;
  threads?: number;
}

/** One core call: apply moves and return the replayed child. */
export interface QubicMovesQuery<TTask> {
  task: TTask;
  ann: string;
  shift: number;
  moves: readonly QubicMove[];
}

/**
 * The two scorer commands a plan needs. Implementations bind no task of their
 * own: the planner passes its task on every query.
 */
export interface QubicPlannerScorer<TTask> {
  probe(query: QubicProbeQuery<TTask>): Awaitable<readonly QubicProbeRow[]>;
  moves(query: QubicMovesQuery<TTask>): Awaitable<QubicMoveResult>;
}

export interface QubicPlannerOptions<TTask> {
  scorer: QubicPlannerScorer<TTask>;
  /** Where free/coupled information comes from (the epoch's core/output neurons). */
  shape: QubicShapeReader;
  /** Epoch/anchor context for scorer calls; a planner belongs to one task. */
  task: TTask;
  /** Beam size kept per depth. */
  beam?: number;
  /** Improving rewires kept per parent, one per slot. */
  width?: number;
  /** Maximum depth. */
  depth?: number;
  /** Stop after this many depths without a new best. */
  patience?: number;
  /** Rank credit per free neuron still available. */
  freeWeight?: number;
  /** Passed through to `probe`. */
  threads?: number;
  /** Monotonic milliseconds; defaults to `Date.now`. */
  clock?: () => number;
}

export const DEFAULT_QUBIC_PLANNER = {
  beam: 4,
  width: 6,
  depth: 40,
  patience: 3,
  freeWeight: 0,
} as const;

/** The scorer's ranking key: higher shift always wins, then lower error. */
export function qubicRank(error: number, shift: number): number {
  return error >= QUBIC_INF ? 1e12 : error - QUBIC_SHIFT_WEIGHT * shift;
}

interface BeamState {
  rank: number;
  ann: string;
  shift: number;
  steps: Design[];
  predicted: number[];
  free: number;
}

export class QubicPlanner<TTask> {
  readonly #scorer: QubicPlannerScorer<TTask>;
  readonly #shape: QubicShapeReader;
  readonly #task: TTask;
  readonly #beam: number;
  readonly #width: number;
  readonly #depth: number;
  readonly #patience: number;
  readonly #freeWeight: number;
  readonly #probeOptions: QubicProbeOptions;
  readonly #clock: () => number;

  constructor(options: QubicPlannerOptions<TTask>) {
    this.#scorer = options.scorer;
    this.#shape = options.shape;
    this.#task = options.task;
    this.#beam = options.beam ?? DEFAULT_QUBIC_PLANNER.beam;
    this.#width = options.width ?? DEFAULT_QUBIC_PLANNER.width;
    this.#depth = options.depth ?? DEFAULT_QUBIC_PLANNER.depth;
    this.#patience = options.patience ?? DEFAULT_QUBIC_PLANNER.patience;
    this.#freeWeight = options.freeWeight ?? DEFAULT_QUBIC_PLANNER.freeWeight;
    this.#probeOptions =
      options.threads === undefined
        ? { readoutOnly: true }
        : { readoutOnly: true, threads: options.threads };
    this.#clock = options.clock ?? Date.now;
  }

  /**
   * A beam plan from `payload`, with each step's exact confirmed rank in
   * `predicted`. Returns an empty plan for a coupled start, when nothing
   * improves, or when the budget expires before the first depth completes.
   */
  async plan(startNode: string, payload: QubicPlannerPayload, budgetMs: number): Promise<Plan> {
    const end = this.#clock() + budgetMs;
    const shape = await this.#shape(payload.ann);
    if (shape.coupled) return { startNode, steps: [], predicted: [] };

    const start: BeamState = {
      rank: qubicRank(payload.err, payload.shift),
      ann: payload.ann,
      shift: payload.shift,
      steps: [],
      predicted: [],
      free: shape.free,
    };
    let beams: BeamState[] = [start];
    let best: BeamState = start;
    let dry = 0;

    for (let depth = 0; depth < this.#depth; depth += 1) {
      const kids: BeamState[] = [];
      const seen = new Set<string>();
      for (const parent of beams) {
        const rows = await this.#scorer.probe({
          task: this.#task,
          ann: parent.ann,
          shift: parent.shift,
          slots: "cone",
          ...this.#probeOptions,
        });
        const bySlot = new Map<number, { rank: number; target: number }>();
        for (const row of rows) {
          const rank = qubicRank(row.error, row.shift);
          if (!(rank < parent.rank)) continue;
          const prior = bySlot.get(row.slot);
          if (prior === undefined || rank < prior.rank)
            bySlot.set(row.slot, { rank, target: row.target });
        }
        const picks = [...bySlot.entries()]
          .sort(([slotA, a], [slotB, b]) => a.rank - b.rank || slotA - slotB)
          .slice(0, this.#width);
        for (const [slot, pick] of picks) {
          const confirmed = await this.#scorer.moves({
            task: this.#task,
            ann: parent.ann,
            shift: parent.shift,
            moves: [[slot, pick.target]],
          });
          const rank = qubicRank(confirmed.error, confirmed.shift);
          if (!(rank < parent.rank) || seen.has(confirmed.ann)) continue;
          seen.add(confirmed.ann);
          const childShape = await this.#shape(confirmed.ann);
          kids.push({
            rank,
            ann: confirmed.ann,
            shift: confirmed.shift,
            steps: [
              ...parent.steps,
              { kind: "move", moves: [[slot, pick.target]], predictedError: rank },
            ],
            predicted: [...parent.predicted, rank],
            free: childShape.free,
          });
        }
        if (this.#clock() > end) break;
      }
      if (kids.length === 0) break;

      kids.sort(
        (a, b) =>
          a.rank - this.#freeWeight * a.free - (b.rank - this.#freeWeight * b.free) ||
          a.rank - b.rank,
      );
      beams = kids.slice(0, this.#beam);
      const first = beams[0];
      if (first === undefined) break;
      let top = first;
      for (const kid of beams) if (kid.rank < top.rank) top = kid;
      if (top.rank < best.rank) {
        best = top;
        dry = 0;
      } else {
        dry += 1;
        if (dry >= this.#patience) break;
      }
      if (this.#clock() > end) break;
    }

    return { startNode, steps: best.steps, predicted: best.predicted };
  }
}
