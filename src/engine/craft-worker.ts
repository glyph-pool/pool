/**
 * Qubic craft worker for the engine craft queue.
 *
 * The worker adapts an engine `CraftRequest` (walker payload plus job params)
 * onto the Qubic crafter's `CraftScorer` seam. The scorer call itself is
 * injected: production wires the scorer HTTP client's `craft` route, tests
 * inject a mock. Nothing here derives a score or invents a child; the queue
 * replays every returned seed through the problem before it becomes a node.
 *
 * A worker built with no scorer reports `available = false`, and its queue
 * fails with `CraftUnavailableError` instead of resolving an empty seed list.
 */
import {
  type CrafterOptions,
  type CraftParams,
  type CraftScorer,
  craftSpec,
  QubicCrafter,
} from "../qubic/crafter.ts";
import type { CraftRequest, CraftWorker, Seed } from "./crafter.ts";
import {
  CraftDesignError,
  CraftError,
  CraftInputError,
  CraftUnavailableError,
  CraftWorkerError,
} from "./crafter.ts";

export interface QubicCraftWorkerOptions {
  id: string;
  /** Null when the scorer has no craft endpoint; the queue sees unavailable. */
  scorer: CraftScorer | null;
  /** Concurrent jobs this worker accepts. Default 1. */
  slots?: number;
  /** Hits wanted, chunk size, early steps, cut floor and threads. */
  crafter?: CrafterOptions;
  /** Injected clock for the crafter's time budget. Default `Date.now`. */
  clock?: () => number;
  /** Override how a request's params become craft params. */
  params?(request: CraftRequest): CraftParams;
}

/** The parent ANN a walker payload carries. */
function parentAnn(payload: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new CraftInputError("craft payload is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CraftInputError("craft payload is not an object");
  }
  if (!("ann" in parsed)) throw new CraftInputError("craft payload has no parent ann");
  const ann = parsed.ann;
  if (typeof ann !== "string" || ann.length === 0) {
    throw new CraftInputError("craft payload has no parent ann");
  }
  return ann;
}

/**
 * Read the Qubic craft params `craftParams` writes into an engine request.
 *
 * `seed`, `pub` and `targets` identify the task; `salt` is the per-job nonce
 * salt. `anchor` and `shiftLimit` are passed through when present.
 */
export function qubicCraftParams(request: CraftRequest): CraftParams {
  const params = request.params;
  const { seed, pub, targets, salt } = params;
  if (typeof seed !== "string" || seed.length === 0) {
    throw new CraftInputError(`craft params for ${request.identity} have no mining seed`);
  }
  if (typeof pub !== "string" || pub.length === 0) {
    throw new CraftInputError(`craft params for ${request.identity} have no public key`);
  }
  if (typeof targets !== "string" || targets.length === 0) {
    throw new CraftInputError(`craft params for ${request.identity} have no targets`);
  }
  if (typeof salt !== "string" && typeof salt !== "number" && typeof salt !== "bigint") {
    throw new CraftInputError(`craft params for ${request.identity} have no usable salt`);
  }
  const anchor = params.anchor;
  if (anchor !== undefined && anchor !== null && typeof anchor !== "string") {
    throw new CraftInputError(`craft params for ${request.identity} have an invalid anchor`);
  }
  const shiftLimit = params.shiftLimit;
  if (shiftLimit !== undefined && !Number.isInteger(shiftLimit)) {
    throw new CraftInputError(`craft params for ${request.identity} have an invalid shift limit`);
  }
  return {
    seed,
    pub,
    targets,
    salt,
    ...(anchor === undefined ? {} : { anchor }),
    ...(shiftLimit === undefined ? {} : { shiftLimit: shiftLimit as number }),
  };
}

/** A `CraftWorker` backed by the Qubic crafter and its scorer seam. */
export class QubicCraftWorker implements CraftWorker {
  readonly id: string;
  readonly slots: number;
  readonly #crafter: QubicCrafter | null;
  readonly #params: (request: CraftRequest) => CraftParams;

  constructor(options: QubicCraftWorkerOptions) {
    this.id = options.id;
    this.slots = Math.max(1, Math.floor(options.slots ?? 1));
    this.#crafter =
      options.scorer === null
        ? null
        : new QubicCrafter(options.scorer, options.crafter ?? {}, options.clock ?? Date.now);
    this.#params = options.params ?? qubicCraftParams;
  }

  get available(): boolean {
    return this.#crafter !== null;
  }

  async craft(request: CraftRequest): Promise<Seed[]> {
    const crafter = this.#crafter;
    if (crafter === null) {
      throw new CraftUnavailableError(
        `scorer craft endpoint is not available for worker ${this.id}`,
      );
    }
    let supported = false;
    try {
      supported = craftSpec(request.design) !== null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CraftDesignError(`design ${request.design.kind} is invalid: ${message}`);
    }
    if (!supported) {
      throw new CraftDesignError(`design ${request.design.kind} cannot be crafted`);
    }
    const ann = parentAnn(request.payload);
    const params = this.#params(request);
    let seeds: bigint[];
    try {
      seeds = await crafter.craft({ ann }, request.design, params, request.budgetMs);
    } catch (error) {
      if (error instanceof CraftError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new CraftWorkerError(`craft worker ${this.id} failed: ${message}`, { cause: error });
    }
    // BigInt seeds do not survive JSON; the engine carries them as decimal strings.
    return seeds.map((seed) => seed.toString());
  }
}
