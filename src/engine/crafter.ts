/**
 * Craft queue, ported from the pool-engine prototype.
 *
 * A design is turned into seeds by a craft worker. The queue never trusts the
 * worker's score: every seed is replayed locally before a child is returned.
 */
import type { Design } from "./planner.ts";

export type Seed = number | string;

export interface CraftRequest {
  identity: string;
  payload: string;
  design: Design;
  params: Record<string, unknown>;
  budgetMs: number;
}

export interface CraftWorker {
  id: string;
  craft(request: CraftRequest): Promise<Seed[]>;
}

export interface CraftProblem<P> {
  decode(text: string): P;
  encode(payload: P): string;
  replay(parent: P, seed: Seed, params: Record<string, unknown>): { payload: P; error: number };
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

interface Pending {
  priority: number;
  sequence: number;
  request: CraftRequest;
  resolve: (seeds: Seed[]) => void;
  reject: (error: unknown) => void;
}

export class CraftQueue<P> {
  readonly #workers: CraftWorker[];
  readonly #problem: CraftProblem<P>;
  readonly #store: CraftStore;
  readonly #hooks: CraftHooks;
  readonly #budgetMs: number;
  readonly #pending: Pending[] = [];
  readonly #busy = new Set<string>();
  #sequence = 0;

  constructor(options: {
    workers: CraftWorker[];
    problem: CraftProblem<P>;
    store: CraftStore;
    hooks: CraftHooks;
    budgetMs?: number;
  }) {
    this.#workers = options.workers;
    this.#problem = options.problem;
    this.#store = options.store;
    this.#hooks = options.hooks;
    this.#budgetMs = options.budgetMs ?? 240_000;
  }

  get available(): boolean {
    return this.#workers.length > 0;
  }

  get queued(): number {
    return this.#pending.length;
  }

  async seeds(
    identity: string,
    payload: string,
    design: Design,
    params: Record<string, unknown>,
    priority = 0,
    budgetMs = this.#budgetMs,
  ): Promise<Seed[]> {
    if (!this.available) return [];
    const promise = new Promise<Seed[]>((resolve, reject) => {
      this.#pending.push({
        priority,
        sequence: this.#sequence++,
        request: { identity, payload, design, params, budgetMs },
        resolve,
        reject,
      });
      this.#pending.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
    });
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
    const seeds = await this.seeds(identity, parent.payload, design, params, priority, budgetMs);
    const limit = this.#hooks.maxChildError(identity, parent);
    let best: { payload: P; error: number; seed: Seed } | null = null;
    for (const seed of seeds) {
      const replay = this.#problem.replay(payload, seed, params);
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

  #drain(): void {
    for (;;) {
      const worker = this.#workers.find((candidate) => !this.#busy.has(candidate.id));
      const pending = this.#pending[0];
      if (!worker || !pending) return;
      this.#pending.shift();
      this.#busy.add(worker.id);
      void worker
        .craft(pending.request)
        .then((seeds) => pending.resolve(seeds))
        .catch((error: unknown) => {
          void this.#hooks.event("craft", pending.request.identity, `${worker.id}: ${String(error)}`);
          pending.resolve([]);
        })
        .finally(() => {
          this.#busy.delete(worker.id);
          this.#drain();
        });
    }
  }
}
