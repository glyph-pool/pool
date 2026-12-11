/**
 * Boundary between the provider job source and the engine line runtime.
 *
 * The engine owns logical lines and picks a parent for the next job; the
 * provider job source owns every validity rule, the identity lease, durable job
 * reuse and the deadline. This module is only the contract plus validation: it
 * performs no I/O and never chooses a parent by itself.
 *
 * A selection is advisory. Anything the provider cannot verify (unknown shape,
 * out-of-range values, an ANN of the wrong length, a parent beyond the anchor or
 * above the shift limit) is rejected and the provider-selected parent stands.
 */
import { z } from "zod";
import { MAX_SHIFT, ROOT_PARENT_INDEX } from "../mining/job.ts";
import type { MiningWalk, MiningWalkArm } from "../mining/types.ts";
import { ANN_BYTES } from "../protocol/constants.ts";

/** bpp9000 nonce derivations: L in 1..10, K in 0..255. */
const MAX_WALK_L = 10;
const MAX_WALK_K = 255;
/** The rig samples an arm by integer relative weight; zero-weight arms never fire. */
const MAX_WALK_ARMS = 32;
const MAX_WALK_WEIGHT = 2 ** 31 - 1;
/** Population links for bpp9000 (`LINKS = 3072`). */
const MAX_WALK_SLOT = 3_071;
const MAX_CUT_STEPS = 1_000;
const MAX_UINT64 = 18_446_744_073_709_551_615n;

/** One walk shape: `[L, K, weight]`, weight a positive relative integer. */
export type EngineWalkArm = MiningWalkArm;

/** Optional `job.walk` parameters with the shared GPP job shape. */
export type EngineWalkParams = MiningWalk;

/** One engine-selected parent, in the shape of a GPP/1 job parent. */
export interface EngineJobParent {
  tick: number;
  index: number;
  /** Parent error count; advisory, the provider re-rates for acceptance. */
  score: bigint;
  shift: number;
  ann: Uint8Array;
  /** Lineage recorded with the durable parent use when the engine knows it. */
  depth?: number | null;
  childCount?: number | null;
  anchorTick?: number | null;
}

/**
 * Everything the engine may use to choose a parent. The provider source fills
 * it after leases, provider freshness and the scorer gate have all passed, so a
 * hook never sees work the pool would not issue anyway.
 */
export interface EngineJobRequest {
  epoch: number;
  /** Provider identity (60-character Qubic identity) the job is issued for. */
  identity: string;
  userId: string;
  rigId: string;
  /**
   * Wire-compatibility lane. The pool runs one GPP session and one job per rig,
   * so the engine always receives 0 and may ignore this field.
   */
  lane: number;
  /** A/B parent ranking for this lane. */
  parentPolicy?: "best" | "easy";
  /** Provider anchor tick the job will carry. */
  anchorTick: number;
  /** Provider task-data shift limit for this anchor. */
  shiftLimit: number;
  /** Pool frame-0 score ceiling; an easy-parent search never exceeds it. */
  threshold?: bigint;
  /** Epoch mining seed (`context.spectrumDigest`), 32 bytes. */
  miningSeed: Uint8Array;
  /** Provider epoch start tick, when the context exposes it. */
  initialTick: number | null;
  now: number;
}

export interface EngineJobSelection {
  parent: EngineJobParent;
  /** Omitted for a plain walk; a rig falls back to its own defaults. */
  walk?: EngineWalkParams;
}

/** Optional engine integration consumed by `ProviderJobSource`. */
export interface EngineJobSource {
  /**
   * Choose the parent for one identity. Return `null` when the engine has no
   * line or tip for it; the provider-selected parent is used instead. A thrown
   * error is treated the same way so engine failures never stop mining.
   */
  parentFor(request: EngineJobRequest): Promise<EngineJobSelection | null>;
}

const walkArmSchema = z.tuple([
  z.number().int().min(1).max(MAX_WALK_L),
  z.number().int().min(0).max(MAX_WALK_K),
  z.number().int().min(1).max(MAX_WALK_WEIGHT),
]);

const cutSchema = z
  .array(z.number().int().min(0).max(MAX_WALK_SLOT))
  .min(1)
  .max(MAX_WALK_SLOT + 1)
  .refine((slots) => new Set(slots).size === slots.length, "cut slots must be unique");

const walkSchema = z
  .object({
    arms: z.array(walkArmSchema).min(1).max(MAX_WALK_ARMS),
    salt: z.bigint().min(0n).max(MAX_UINT64),
    cut: cutSchema.optional(),
    cutSteps: z.number().int().min(1).max(MAX_CUT_STEPS).optional(),
  })
  .refine(
    (walk) => (walk.cut === undefined) === (walk.cutSteps === undefined),
    "cut and cutSteps must be provided together",
  );

const parentSchema = z.object({
  tick: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  index: z.number().int().min(0).max(ROOT_PARENT_INDEX),
  score: z.bigint().min(0n),
  shift: z.number().int().min(0).max(MAX_SHIFT),
  ann: z.instanceof(Uint8Array).refine((ann) => ann.byteLength === ANN_BYTES, "ANN length"),
  depth: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  childCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  anchorTick: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});

const selectionSchema = z.object({ parent: parentSchema, walk: z.unknown().optional() });

/** Context rules a parent must satisfy for the job it would be attached to. */
function parentFits(parent: EngineJobParent, request: EngineJobRequest): boolean {
  if (parent.tick > request.anchorTick) return false;
  if (parent.shift > request.shiftLimit) return false;
  if (parent.tick === 0 && parent.index !== ROOT_PARENT_INDEX) return false;
  if (parent.tick !== 0 && parent.index === ROOT_PARENT_INDEX) return false;
  // The virtual root is the only parent with tick 0, and its shift is 0.
  if (parent.tick === 0) return parent.shift === 0;
  if (request.initialTick !== null && parent.tick < request.initialTick) return false;
  if (parent.anchorTick !== null && parent.anchorTick !== undefined) {
    if (parent.anchorTick > parent.tick) return false;
  }
  return true;
}

/**
 * Validate one engine selection against the request it answered. Returns null
 * when the parent is unusable, so the caller can fall back to provider
 * selection; a malformed `walk` is dropped while a valid parent is kept because
 * walk parameters are an optional rig hint.
 */
export function normalizeEngineSelection(
  value: unknown,
  request: EngineJobRequest,
): EngineJobSelection | null {
  const parsed = selectionSchema.safeParse(value);
  if (!parsed.success) return null;
  const parent: EngineJobParent = {
    ...parsed.data.parent,
    depth: parsed.data.parent.depth ?? null,
    childCount: parsed.data.parent.childCount ?? null,
    anchorTick: parsed.data.parent.anchorTick ?? null,
  };
  if (!parentFits(parent, request)) return null;
  const walk = walkSchema.safeParse(parsed.data.walk);
  if (!walk.success) return { parent };
  return {
    parent,
    walk:
      walk.data.cut === undefined
        ? { arms: walk.data.arms, salt: walk.data.salt }
        : {
            arms: walk.data.arms,
            salt: walk.data.salt,
            cut: walk.data.cut,
            cutSteps: walk.data.cutSteps as number,
          },
  };
}
