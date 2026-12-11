/**
 * Qubic seat-aware policy, ported from `qubic.methods:QubicPolicy`.
 *
 * The stall doctor asks three questions:
 *
 * - `classify`: has this identity produced a child yet, is its best network coupled
 *   and still above the decoupling wall, or has it merely stalled?
 * - `freshStart`: which existing node should a fresh line start from?
 * - `priority`: how urgently does this identity need workers? The public
 *   computor ranking decides this: identities whose best sits within the risk
 *   margin of the last qualifying seat are served first, then those within reach
 *   of it.
 *
 * The seat cutoff is fetched from a public endpoint and cached. Fetch and clock
 * are injected so the policy is testable and the runtime decides where the
 * ranking comes from. A failed or malformed refresh keeps the last good cutoff;
 * without a configured endpoint the policy behaves as an unranked identity.
 */
import { z } from "zod";
import type { DoctorPolicy } from "../engine/doctor.ts";
import type { DoctorView } from "../engine/types.ts";

export type QubicPolicyFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The engine policy view; `priority` is the configured allocation class. */
export type QubicPolicyView = DoctorView;

export interface QubicPolicyOptions {
  /**
   * Error above which a coupled network is considered stalled at the
   * decoupling wall. Omit to treat every coupled network as coupled.
   */
  wall?: number;
  /** Public computor seats; the cutoff is the rank of this seat. Protocol default 676. */
  seats?: number;
  /** Rank distance from the cutoff at which an identity is at risk. */
  riskMargin?: number;
  /** Rank distance below the cutoff at which an identity is a candidate. */
  reach?: number;
  /** Fresh-line candidates may be this far above the identity's best. */
  freshMargin?: number;
  /** Public ranking endpoint. Without it no cutoff is fetched. */
  cutoffUrl?: string;
  /** How long a fetched or failed cutoff attempt is reused. */
  cutoffTtlMs?: number;
  /** Per-request timeout for the ranking endpoint. */
  cutoffTimeoutMs?: number;
  /** Allocation class used when the view carries none. */
  defaultPriority?: number;
  fetch?: QubicPolicyFetch;
  now?: () => number;
}

const SHIFT_WEIGHT = 100_000;
const DEFAULT_SEATS = 676;
const DEFAULT_RISK_MARGIN = 100;
const DEFAULT_REACH = 150;
const DEFAULT_FRESH_MARGIN = 100;
const DEFAULT_TTL_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_PRIORITY = 1;

const numeric = z.union([z.number(), z.string().trim().min(1)]).transform((value, ctx) => {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    ctx.addIssue({ code: "custom", message: "must be numeric" });
    return z.NEVER;
  }
  return parsed;
});

/** One public computor row; rows without a usable score or shift are skipped. */
const computorRowSchema = z.object({
  score: numeric,
  shift: numeric.optional().nullable(),
});

const rankingPayloadSchema = z.union([
  z.array(z.unknown()),
  z.object({ computors: z.array(z.unknown()) }),
  z.object({ items: z.array(z.unknown()) }),
]);

function integerAtLeast(value: number, minimum: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be an integer >= ${minimum}`);
  }
  return value;
}

function nonNegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite number >= 0`);
  }
  return value;
}

/** Fold a public score into the engine's one ranking number (lower is better). */
function rankOf(score: number, shift: number): number {
  return score - SHIFT_WEIGHT * shift;
}

/**
 * The rank of the last qualifying seat, or `null` when the endpoint returned
 * fewer rows than there are seats. `undefined` means the payload was malformed;
 * the caller keeps its previous cutoff in that case.
 */
function parseCutoff(payload: unknown, seats: number): number | null | undefined {
  const parsed = rankingPayloadSchema.safeParse(payload);
  if (!parsed.success) return undefined;
  const rows = Array.isArray(parsed.data)
    ? parsed.data
    : "computors" in parsed.data
      ? parsed.data.computors
      : parsed.data.items;
  const ranked: number[] = [];
  for (const row of rows) {
    const computor = computorRowSchema.safeParse(row);
    if (!computor.success) continue;
    ranked.push(rankOf(computor.data.score, computor.data.shift ?? 0));
  }
  ranked.sort((left, right) => left - right);
  if (ranked.length < seats) return null;
  return ranked[seats - 1] ?? null;
}

export class QubicPolicy implements DoctorPolicy {
  readonly #wall: number | null;
  readonly #seats: number;
  readonly #riskMargin: number;
  readonly #reach: number;
  readonly #freshMargin: number;
  readonly #cutoffUrl: string | null;
  readonly #ttlMs: number;
  readonly #timeoutMs: number;
  readonly #defaultPriority: number;
  readonly #fetch: QubicPolicyFetch;
  readonly #now: () => number;

  #cutoff: number | null = null;
  #attemptAt: number | null = null;
  #inFlight: Promise<number | null> | null = null;

  constructor(options: QubicPolicyOptions = {}) {
    this.#wall = options.wall === undefined ? null : nonNegative(options.wall, "wall");
    this.#seats = integerAtLeast(options.seats ?? DEFAULT_SEATS, 1, "seats");
    this.#riskMargin = nonNegative(options.riskMargin ?? DEFAULT_RISK_MARGIN, "riskMargin");
    this.#reach = nonNegative(options.reach ?? DEFAULT_REACH, "reach");
    this.#freshMargin = nonNegative(options.freshMargin ?? DEFAULT_FRESH_MARGIN, "freshMargin");
    this.#ttlMs = nonNegative(options.cutoffTtlMs ?? DEFAULT_TTL_MS, "cutoffTtlMs");
    this.#timeoutMs = integerAtLeast(
      options.cutoffTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      1,
      "cutoffTimeoutMs",
    );
    this.#defaultPriority = options.defaultPriority ?? DEFAULT_PRIORITY;
    const url = options.cutoffUrl?.trim();
    this.#cutoffUrl = url && url.length > 0 ? url : null;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#now = options.now ?? Date.now;
  }

  classify(view: QubicPolicyView): string {
    if (view.bestError === null || view.children === 0) return "root";
    if (view.decoupledState === "coupled" && (this.#wall === null || view.bestError > this.#wall)) {
      return "coupled";
    }
    return "stalled";
  }

  freshStart(
    view: QubicPolicyView,
    candidates: { id: string; error: number; depth: number }[],
  ): string | null {
    const best = view.bestError;
    if (best === null) return null;
    const used = new Set(view.lineStarts);
    const within = candidates.filter(
      (candidate) => !used.has(candidate.id) && candidate.error <= best + this.#freshMargin,
    );
    within.sort((left, right) => left.error - right.error || right.depth - left.depth);
    return within[0]?.id ?? null;
  }

  /** The cached cutoff; does not fetch. */
  cachedCutoff(): number | null {
    return this.#cutoff;
  }

  /**
   * The current seat cutoff, refreshed when the cache is older than the TTL.
   * Concurrent callers share one request. Never throws: a failed request keeps
   * the last good cutoff (or `null` when there was none).
   */
  async cutoff(): Promise<number | null> {
    if (this.#cutoffUrl === null) return null;
    const now = this.#now();
    if (this.#attemptAt !== null && now - this.#attemptAt < this.#ttlMs) return this.#cutoff;
    return await this.#refresh();
  }

  /** Force a refresh regardless of age. Never throws. */
  async refreshCutoff(): Promise<number | null> {
    if (this.#cutoffUrl === null) return null;
    return await this.#refresh();
  }

  priority(view: QubicPolicyView): number {
    const base = view.priority ?? this.#defaultPriority;
    const cutoff = this.#cutoff;
    const best = view.bestError;
    if (cutoff === null || best === null) return base;
    if (Math.abs(best - cutoff) <= this.#riskMargin) return base + 2;
    if (best <= cutoff + this.#reach) return base + 1;
    return base;
  }

  async #refresh(): Promise<number | null> {
    if (this.#inFlight !== null) return await this.#inFlight;
    const attempt = this.#load().finally(() => {
      this.#inFlight = null;
    });
    this.#inFlight = attempt;
    return await attempt;
  }

  async #load(): Promise<number | null> {
    let next: number | null | undefined;
    try {
      const url = this.#cutoffUrl;
      if (url === null) return this.#cutoff;
      next = await this.#request(url);
    } catch {
      next = undefined;
    }
    this.#attemptAt = this.#now();
    if (next !== undefined) this.#cutoff = next;
    return this.#cutoff;
  }

  async #request(url: string): Promise<number | null | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("cutoff request timed out")),
      this.#timeoutMs,
    );
    try {
      const response = await this.#fetch(url, {
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!response.ok) return undefined;
      const payload: unknown = await response.json();
      return parseCutoff(payload, this.#seats);
    } finally {
      clearTimeout(timer);
    }
  }
}
