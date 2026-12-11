/**
 * Root-search variants, ported from the pool-engine prototype's
 * `qubic.methods.QubicRootVariants`.
 *
 * Every root search offers plain walks. When the root's network is coupled
 * (the output neuron sits inside the control neuron's backward closure), the
 * core has readers that source the output; rewiring those slots in the first
 * steps of a walk cuts the output out of the core, so the search can descend
 * from a decoupled network instead of stalling at the coupled wall.
 *
 * A cut walk is long enough (at least `cutK` steps) that the constrained first
 * steps do not have to pay for themselves; the rest of the walk descends from
 * whatever the cut left behind.
 */

/** Walk shape: `[length, k, weight]`, as the miner's seed packs it. */
export type RootArm = readonly [length: number, k: number, weight: number];

/** One root-search job variant: plain arms, or a cut walk with the slots to rewire. */
export interface RootVariant {
  readonly arms: readonly RootArm[];
  /** Slot indices rewired in the first `cutSteps` mutation steps. */
  readonly cut?: readonly number[];
  readonly cutSteps?: number;
}

/** The part of an ANN shape the root search reads. */
export interface RootShape {
  /** The output is inside the control closure. */
  readonly coupled: boolean;
  /** Sorted core slots whose source is the output. */
  readonly readers: readonly number[];
}

export interface RootVariantsConfig {
  /** Most root readers to cut; a longer reader list takes its first entries. */
  readonly maxSlots: number;
  /** Minimum length of a cut walk, so the constrained start can explore. */
  readonly cutK: number;
  /** Arms a plain root walk samples. */
  readonly plainArms: readonly RootArm[];
}

export type RootVariantsOptions = Partial<RootVariantsConfig>;

export const DEFAULT_ROOT_VARIANTS: RootVariantsConfig = {
  maxSlots: 3,
  cutK: 36,
  plainArms: [[10, 0, 1]],
};

/** Length of the cut walk's arm, matching the prototype's fixed `[10, K, 1]`. */
const CUT_ARM_LENGTH = 10;

/** The prototype spends one step cutting up to two slots, two for three, four beyond. */
export function cutStepsFor(slots: number): number {
  if (slots <= 2) {
    return 1;
  }
  return slots === 3 ? 2 : 4;
}

/**
 * Variants for a root whose shape is already known: the plain arms, then a cut
 * walk when the network is coupled and the core reads the output.
 */
export function rootVariants(shape: RootShape, options: RootVariantsOptions = {}): RootVariant[] {
  const config = { ...DEFAULT_ROOT_VARIANTS, ...options };
  const out: RootVariant[] = [{ arms: config.plainArms }];
  if (!shape.coupled || shape.readers.length === 0) {
    return out;
  }
  const slots = shape.readers.slice(0, config.maxSlots);
  const steps = cutStepsFor(slots.length);
  out.push({
    arms: [[CUT_ARM_LENGTH, Math.max(steps, config.cutK), 1]],
    cut: slots,
    cutSteps: steps,
  });
  return out;
}

/** Reads a root's shape, as the prototype's problem hook does. */
export interface RootShapeSource<P> {
  shape(root: P): RootShape;
}

/**
 * Root-search variants for one problem. The prototype's constructor took the
 * problem and read `problem.shape(root)`; this is the same contract in TS.
 */
export class QubicRootVariants<P> {
  readonly #problem: RootShapeSource<P>;
  readonly #config: RootVariantsConfig;

  constructor(problem: RootShapeSource<P>, options: RootVariantsOptions = {}) {
    this.#problem = problem;
    this.#config = { ...DEFAULT_ROOT_VARIANTS, ...options };
  }

  variants(root: P): RootVariant[] {
    return rootVariants(this.#problem.shape(root), this.#config);
  }
}
