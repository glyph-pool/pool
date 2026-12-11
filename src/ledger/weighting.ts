import { BPP9000_WINDOW_WIDTH, LedgerValidationError, MAX_SHIFT } from "./money.ts";

/** Versioned, published weight formula identifier. */
export const WEIGHT_FORMULA_V2 = "bpp9000_progress_v2";

export interface WeightInput {
  score: bigint;
  shift: number;
  poolThreshold: bigint;
  parentScore?: bigint | null | undefined;
  parentShift?: number | null | undefined;
  parentDepth?: number | null | undefined;
}

export interface WeightBreakdown {
  formula: string;
  score: string;
  shift: number;
  poolThreshold: string;
  quality: string;
  shiftFactor: string;
  parentScore: string | null;
  parentShift: number;
  errorGain: string;
  progressFactor: string;
  shiftGain: number;
  shiftProgressFactor: string;
  parentDepth: number;
  depthFactor: string;
  weight: string;
}

const MAX_DEPTH = 4096;

function nonNegativeInteger(value: number, label: string, max: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new LedgerValidationError(`${label} must be an integer in [0, ${max}]`);
  }
  return value;
}

/**
 * Weight one provider-accepted share.
 *
 * `quality` rewards a lower error against the provider threshold.
 * `shiftFactor` rewards the primary rank (shift).
 * `progressFactor` rewards error improvement over the parent on the same frames.
 * `shiftProgressFactor` rewards a shift advance over that parent.
 * `depthFactor` rewards work deeper in the provider tree, where a child must
 * beat a stronger frontier node. Every term is integer-only and no factor can
 * reduce an accepted share to zero.
 */
export function shareWeightV2(input: WeightInput): {
  weight: bigint;
  breakdown: WeightBreakdown;
} {
  let score = input.score;
  if (score < 0n) score = 0n;
  if (score > BPP9000_WINDOW_WIDTH) score = BPP9000_WINDOW_WIDTH;
  const shift = nonNegativeInteger(input.shift, "shift", MAX_SHIFT);
  const threshold = input.poolThreshold > 0n ? input.poolThreshold : BPP9000_WINDOW_WIDTH;
  const quality = threshold >= score ? threshold - score + 1n : 1n;
  const shiftFactor = 1n + BigInt(shift) * 4n;

  const parentScore =
    input.parentScore !== null && input.parentScore !== undefined && input.parentScore > 0n
      ? input.parentScore
      : null;
  const parentShift =
    input.parentShift === null || input.parentShift === undefined
      ? null
      : nonNegativeInteger(input.parentShift, "parentShift", MAX_SHIFT);
  const depth = nonNegativeInteger(input.parentDepth ?? 0, "parentDepth", MAX_DEPTH);

  const errorGain = parentScore !== null && parentScore > score ? parentScore - score : 0n;
  const progressFactor = 1n + errorGain / 64n;
  const shiftGain = parentShift !== null && shift > parentShift ? shift - parentShift : 0;
  const shiftProgressFactor = 1n + BigInt(shiftGain) * 8n;
  const depthFactor = 1n + BigInt(depth) / 16n;

  const weight = quality * shiftFactor * progressFactor * shiftProgressFactor * depthFactor;
  return {
    weight,
    breakdown: {
      formula: WEIGHT_FORMULA_V2,
      score: score.toString(10),
      shift,
      poolThreshold: threshold.toString(10),
      quality: quality.toString(10),
      shiftFactor: shiftFactor.toString(10),
      parentScore: parentScore === null ? null : parentScore.toString(10),
      parentShift: parentShift ?? 0,
      errorGain: errorGain.toString(10),
      progressFactor: progressFactor.toString(10),
      shiftGain,
      shiftProgressFactor: shiftProgressFactor.toString(10),
      parentDepth: depth,
      depthFactor: depthFactor.toString(10),
      weight: weight.toString(10),
    },
  };
}
