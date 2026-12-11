/**
 * Craft queue, ported from the pool-engine prototype.
 *
 * A design is turned into seeds by a craft worker. The queue never trusts the
 * worker's score: every seed is replayed locally before a child is returned.
 *
 * The queue is bounded: callers fail with `CraftQueueFullError` instead of
 * growing an unbounded backlog, and a missing or failed worker fails typed
 * (`CraftUnavailableError`, `CraftWorkerError`) instead of resolving empty.
 */
import type { Design } from "./planner.ts";

export type Seed = number | string;

export interface CraftRequest {
  identity: string;
  /** Engine line that requested the child; used for priority and logging. */
  line: string;
  payload: string;
  design: Design;
  params: Record<string, unknown>;
  budgetMs: number;
}

export interface CraftWorker {
  id: string;
  /** Concurrent jobs this worker accepts. Default 1. */
  slots?: number;
  /** False when the worker has no usable backend; the queue skips it. */
  readonly available?: boolean;
  craft(request: CraftRequest): Promise<Seed[]>;
}

export interface CraftReplay<P> {
  payload: P;
  error: number;
}

export interface CraftProblem<P> {
  decode(text: string): P;
  encode(payload: P): string;
  replay(
    parent: P,
    seed: Seed,
    params: Record<string, unknown>,
  ): CraftReplay<P> | Promise<CraftReplay<P>>;
  craftParams(payload: P, design: Design): Record<string, unknown>;
}

export interface CraftStore {
  node(id: string): { id: string; identity: string; payload: string; error: number } | null;
  addNode(input: {
    id: string;
    identity: string;
    parent: string;
    seed: Seed;
    params: Record<string, unknown>;
    error: number;
    line: string;
    payload: string;
    tag: string;
  }): { id: string; error: number };
}

export interface CraftHooks {
  maxChildError(identity: string, parent: { id: string; error: number }): number;
  enqueue(node: { id: string; error: number }): void;
  nodeId(identity: string, parent: string, seed: Seed, params: Record<string, unknown>): string;
  event(kind: string, identity: string | null, text: string): void;
}

/** Base class for craft failures so callers can tell them from engine errors. */
export class CraftError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** No worker or scorer craft endpoint is configured for this queue. */
export class CraftUnavailableError extends CraftError {
  constructor(message = "craft endpoint is not available") {
    super("CRAFT_UNAVAILABLE", message);
  }
}

/** The bounded queue is at capacity; the caller may retry after a drain. */
export class CraftQueueFullError extends CraftError {
  readonly capacity: number;

  constructor(capacity: number) {
    super("CRAFT_QUEUE_FULL", `craft queue is full (${capacity} pending)`);
    this.capacity = capacity;
  }
}

/** A worker failed instead of returning seeds; nothing is silently dropped. */
export class CraftWorkerError extends CraftError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("CRAFT_WORKER_FAILED", message);
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** The design cannot be expressed as a craft request (never sent to a worker). */
export class CraftDesignError extends CraftError {
  constructor(message: string) {
    super("CRAFT_DESIGN_UNSUPPORTED", message);
  }
}

/** The request parameters cannot form a scorer craft call. */
export class CraftInputError extends CraftError {
  constructor(message: string) {
    super("CRAFT_INPUT_INVALID", message);
  }
}

interface Pending {
  priority: number;
  sequence: number;
  request: CraftRequest;
  resolve: (seeds: Seed[]) => void;
  reject: (error: unknown) => void;
}

function isSeed(value: unknown): value is Seed {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function asCraftError(worker: string, error: unknown): CraftError {
  if (error instanceof CraftError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new CraftWorkerError(`craft worker ${worker} failed: ${message}`, { cause: error });
}

export class CraftQueue<P> {
  readonly #workers: CraftWorker[];
  readonly #problem: CraftProblem<P>;
  readonly #store: CraftStore;
  readonly #hooks: CraftHooks;
  readonly #budgetMs: number;
  readonly #capacity: number;
  readonly #pending: Pending[] = [];
  readonly #busy = new Map<string, number>();
  #sequence = 0;

  constructor(options: {
    workers: CraftWorker[];
    problem: CraftProblem<P>;
    store: CraftStore;
    hooks: CraftHooks;
    budgetMs?: number;
    /** Maximum queued (not yet running) requests. Default 256. */
    maxQueued?: number;
  }) {
    this.#workers = options.workers;
    this.#problem = options.problem;
    this.#store = options.store;
    this.#hooks = options.hooks;
    this.#budgetMs = options.budgetMs ?? 240_000;
    this.#capacity = Math.max(1, Math.floor(options.maxQueued ?? 256));
  }

  get available(): boolean {
    return this.#workers.some((worker) => worker.available !== false);
  }

  get queued(): number {
    return this.#pending.length;
  }

  get capacity(): number {
    return this.#capacity;
  }

  /**
   * Queue a craft request. Higher priority wins; equal priorities are FIFO,
   * which spreads work across lines in arrival order. The promise rejects with
   * a typed error when the queue is full or no worker is available.
   */
  async seeds(
    identity: string,
    payload: string,
    design: Design,
    params: Record<string, unknown>,
    priority = 0,
    budgetMs = this.#budgetMs,
    line = "",
  ): Promise<Seed[]> {
    if (!this.available) {
      throw new CraftUnavailableError("craft queue has no available worker");
    }
    if (this.#pending.length >= this.#capacity) {
      throw new CraftQueueFullError(this.#capacity);
    }
    const { promise, resolve, reject } = Promise.withResolvers<Seed[]>();
    this.#pending.push({
      priority,
      sequence: this.#sequence++,
      request: { identity, line, payload, design, params, budgetMs },
      resolve,
      reject,
    });
    this.#pending.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
    this.#drain();
    return promise;
  }

  async craftChild(
    identity: string,
    parent: { id: string; payload: string; error: number },
    design: Design,
    line: string,
    priority = 0,
    budgetMs = this.#budgetMs,
    tag = "crafted",
  ): Promise<{ id: string; error: number } | null> {
    const payload = this.#problem.decode(parent.payload);
    const params = this.#problem.craftParams(payload, design);
    const seeds = await this.seeds(
      identity,
      parent.payload,
      design,
      params,
      priority,
      budgetMs,
      line,
    );
    const limit = this.#hooks.maxChildError(identity, parent);
    let best: { payload: P; error: number; seed: Seed } | null = null;
    for (const seed of seeds) {
      // The worker's score is never used: only the local replay decides.
      const replay = await this.#problem.replay(payload, seed, params);
      if (replay.error <= limit && (best === null || replay.error < best.error)) {
        best = { ...replay, seed };
      }
    }
    if (best === null) return null;
    const id = this.#hooks.nodeId(identity, parent.id, best.seed, params);
    const existing = this.#store.node(id);
    const node =
      existing ??
      this.#store.addNode({
        id,
        identity,
        parent: parent.id,
        seed: best.seed,
        params,
        error: best.error,
        line,
        payload: this.#problem.encode(best.payload),
        tag,
      });
    this.#hooks.enqueue(node);
    return node;
  }

  #slots(worker: CraftWorker): number {
    return Math.max(1, Math.floor(worker.slots ?? 1));
  }

  #drain(): void {
    for (;;) {
      const worker = this.#workers.find(
        (candidate) =>
          candidate.available !== false &&
          (this.#busy.get(candidate.id) ?? 0) < this.#slots(candidate),
      );
      if (!worker) {
        // A worker may have gone unavailable while requests waited; fail those
        // requests instead of leaving them pending forever.
        if (this.#workers.every((candidate) => candidate.available === false)) {
          const error = new CraftUnavailableError("every craft worker is unavailable");
          for (const pending of this.#pending.splice(0)) {
            this.#hooks.event("craft", pending.request.identity, error.message);
            pending.reject(error);
          }
        }
        return;
      }
      const pending = this.#pending[0];
      if (!pending) return;
      this.#pending.shift();
      this.#busy.set(worker.id, (this.#busy.get(worker.id) ?? 0) + 1);
      let job: Promise<Seed[]>;
      try {
        job = worker.craft(pending.request);
      } catch (error) {
        job = Promise.reject(error);
      }
      void job
        .then((seeds) => {
          if (!Array.isArray(seeds) || !seeds.every(isSeed)) {
            throw new CraftWorkerError(`craft worker ${worker.id} returned invalid seeds`);
          }
          pending.resolve(seeds);
        })
        .catch((error: unknown) => {
          const crafted = asCraftError(worker.id, error);
          this.#hooks.event(
            "craft",
            pending.request.identity,
            `${worker.id}: ${crafted.code}: ${crafted.message}`,
          );
          pending.reject(crafted);
        })
        .finally(() => {
          const running = (this.#busy.get(worker.id) ?? 1) - 1;
          if (running <= 0) this.#busy.delete(worker.id);
          else this.#busy.set(worker.id, running);
          this.#drain();
        });
    }
  }
}
