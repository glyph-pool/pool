/**
 * Design crafting, ported from the pool-engine prototype's
 * `qubic.methods.QubicCrafter`.
 *
 * A design is one or more wiring changes the planner wants a walk to carry.
 * The scorer searches nonces whose mutation stream makes those changes; this
 * module turns the design into the scorer's craft spec and packs each hit into
 * a walk seed. It never invents a seed: a seed exists only for a counter the
 * scorer reported as a hit, and the engine replays every one before use.
 *
 * Kinds:
 * - `move` / `cut` (one change): an L=1 exploit walk that may apply the change
 *   anywhere in its 1000 steps; the walk keeps it when it does not worsen the
 *   network, which is what an improving design does.
 * - `seq` (ordered changes, e.g. a costly cut then its compensation): the
 *   first change must land in an early explore step, later ones after it.
 * - `cutset`: the listed slots are rewired to anything within the first short
 *   span of an L=10 walk.
 */

/** One wiring change: `[slot, target]`. Mirrors the ANN module's move tuple. */
export type CraftMove = readonly [slot: number, target: number];

/** The part of a design the crafter reads. Compatible with the engine `Design`. */
export interface CraftDesign {
  readonly kind: string;
  readonly moves: readonly unknown[];
  readonly predictedError?: number | null;
  readonly note?: string;
}

/** The task fields the scorer needs for a craft search. */
export interface CraftTask {
  /** Mining seed (spectrum digest), 32-byte hex. */
  readonly seed: string;
  /** Identity public key, 32-byte hex. */
  readonly pub: string;
  readonly anchor?: string | null;
  /** Target bit string (one character per hour). */
  readonly targets: string;
  readonly shiftLimit?: number;
}

/** Job parameters a craft search runs under; `salt` is nonce bytes 16-23. */
export interface CraftParams extends CraftTask {
  readonly salt: number | bigint | string;
}

/** A scorer overlap hit: nonce counter and the K that keeps the first change. */
export interface CraftHit {
  readonly counter: number | bigint;
  readonly k: number;
}

/** One `craft` command: walk shape, spec, salt and search budget. */
export interface CraftQuery {
  readonly task: CraftTask;
  readonly ann: string;
  /** Walk length L (1..10). */
  readonly L: number;
  /** Explore steps K (0..255). */
  readonly K: number;
  readonly spec: string;
  readonly salt: number | bigint | string;
  /** Hits still wanted. */
  readonly want: number;
  /** Nonces to try per scorer call. */
  readonly maxTries: number;
  readonly threads: number;
}

/** Injected craft scorer, e.g. the scorer's `craft` command. */
export interface CraftScorer {
  craft(query: CraftQuery): Promise<readonly CraftHit[]> | readonly CraftHit[];
}

export interface CrafterConfig {
  /** Hits wanted per design. */
  readonly want: number;
  /** Nonces per scorer call (the prototype's `chunk_tries`). */
  readonly chunkTries: number;
  /** Explore steps before `seq`'s first change may land. */
  readonly earlySteps: number;
  /** Minimum walk length for a `cutset` search. */
  readonly cutK: number;
  /** Scorer worker threads. */
  readonly threads: number;
}

export type CrafterOptions = Partial<CrafterConfig>;

export const DEFAULT_CRAFTER: CrafterConfig = {
  want: 8,
  chunkTries: 2_000_000,
  earlySteps: 8,
  cutK: 36,
  threads: 1,
};

/** Seed layout: `L << 52 | K << 44 | counter` (44 counter bits). */
const COUNTER_BITS = 44n;
const COUNTER_MASK = (1n << COUNTER_BITS) - 1n;

/** Pack a walk shape and nonce counter exactly as a rig's seed carries it. */
export function seedOf(length: number, cut: number, counter: number | bigint): bigint {
  const counterValue = BigInt(counter);
  if (!Number.isInteger(length) || length < 0 || length > 0xf) {
    throw new RangeError("walk length must be an integer in 0..15");
  }
  if (!Number.isInteger(cut) || cut < 0 || cut > 0xff) {
    throw new RangeError("explore steps must be an integer in 0..255");
  }
  if (counterValue < 0n || counterValue > COUNTER_MASK) {
    throw new RangeError("nonce counter must fit 44 bits");
  }
  return (BigInt(length) << 52n) | (BigInt(cut) << COUNTER_BITS) | counterValue;
}

/** Unpack a seed into its walk shape and nonce counter. */
export function walkShape(seed: number | bigint | string): {
  L: number;
  K: number;
  counter: number;
} {
  const value = BigInt(seed);
  if (value < 0n) {
    throw new RangeError("seed must not be negative");
  }
  return {
    L: Number((value >> 52n) & 0xfn),
    K: Number((value >> COUNTER_BITS) & 0xffn),
    counter: Number(value & COUNTER_MASK),
  };
}

function moveOf(value: unknown): CraftMove {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new TypeError("a design move must be a [slot, target] pair");
  }
  const [slot, target] = value as readonly unknown[];
  if (!Number.isInteger(slot) || !Number.isInteger(target)) {
    throw new TypeError("a design move must hold integer slot and target");
  }
  return [slot as number, target as number];
}

/** Steps a cutset needs, matching the prototype: one for up to two slots, two for three, four beyond. */
export function cutsetSteps(slots: number): number {
  if (slots <= 2) {
    return 1;
  }
  return slots === 3 ? 2 : 4;
}

export interface CraftOperation {
  readonly L: number;
  readonly K: number;
  readonly spec: string;
}

/**
 * The scorer spec for a design, or null when the kind or its move count cannot
 * be crafted. Specs use the scorer's own vocabulary:
 * `seq:1000:Kmax:slot:target,...` and `cut:S:slot,...`.
 */
export function craftSpec(
  design: CraftDesign,
  config: Pick<CrafterConfig, "earlySteps" | "cutK"> = DEFAULT_CRAFTER,
): CraftOperation | null {
  const moves = design.moves.map(moveOf);
  if (moves.length === 0) {
    return null;
  }
  const single = moves.length === 1 ? moves[0] : undefined;
  if ((design.kind === "move" || design.kind === "cut") && single !== undefined) {
    const [slot, target] = single;
    return { L: 1, K: 0, spec: `seq:1000:0:${slot}:${target}` };
  }
  if (design.kind === "seq") {
    const changes = moves.map(([slot, target]) => `${slot}:${target}`).join(",");
    return { L: 1, K: 0, spec: `seq:1000:${config.earlySteps}:${changes}` };
  }
  if (design.kind === "cutset") {
    const steps = cutsetSteps(moves.length);
    const slots = moves.map(([slot]) => String(slot)).join(",");
    return { L: 10, K: Math.max(steps, config.cutK), spec: `cut:${steps}:${slots}` };
  }
  return null;
}

function taskOf(params: CraftParams): CraftTask {
  return {
    seed: params.seed,
    pub: params.pub,
    targets: params.targets,
    ...(params.anchor === undefined ? {} : { anchor: params.anchor }),
    ...(params.shiftLimit === undefined ? {} : { shiftLimit: params.shiftLimit }),
  };
}

/**
 * Craft worker for Qubic designs. `clock` is injected so the time budget is
 * deterministic under test; production uses wall-clock milliseconds.
 */
export class QubicCrafter {
  readonly #scorer: CraftScorer;
  readonly #config: CrafterConfig;
  readonly #clock: () => number;

  constructor(scorer: CraftScorer, options: CrafterOptions = {}, clock: () => number = Date.now) {
    this.#scorer = scorer;
    this.#config = { ...DEFAULT_CRAFTER, ...options };
    this.#clock = clock;
  }

  get config(): CrafterConfig {
    return this.#config;
  }

  /** Seeds whose walk carries `design` from `parent`, found within `budgetMs`. */
  async craft(
    parent: { readonly ann: string },
    design: CraftDesign,
    params: CraftParams,
    budgetMs: number,
  ): Promise<bigint[]> {
    const operation = craftSpec(design, this.#config);
    if (operation === null) {
      return [];
    }
    const task = taskOf(params);
    const seeds: bigint[] = [];
    const end = this.#clock() + budgetMs;
    while (seeds.length < this.#config.want && this.#clock() < end) {
      const hits = await this.#scorer.craft({
        task,
        ann: parent.ann,
        L: operation.L,
        K: operation.K,
        spec: operation.spec,
        salt: params.salt,
        want: this.#config.want - seeds.length,
        maxTries: this.#config.chunkTries,
        threads: this.#config.threads,
      });
      for (const hit of hits) {
        seeds.push(seedOf(operation.L, hit.k, hit.counter));
      }
    }
    return seeds;
  }
}
