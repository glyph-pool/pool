/**
 * Line walker, ported from the pool-engine prototype.
 *
 * A line owns one lane job and a current tip. The walker posts the job, reads
 * results, replays every promising seed through the problem, records verified
 * children and moves to the best one. It never trusts a worker's score.
 */
import { createHash } from "node:crypto";

export type Seed = number | string;

export interface WalkerNode {
  id: string;
  identity: string;
  parent: string | null;
  seed: Seed | null;
  params: Record<string, unknown>;
  error: number;
  line: string | null;
  depth: number;
  payload: string;
  chainRef: string | null;
  silentWalks: number;
  tags: string[];
}

export interface WalkerLine {
  id: string;
  identity: string;
  kind: "walk" | "root";
  start: string;
  tip: string;
  state: "active" | "retired" | "exhausted";
  variant: unknown;
  note: string;
}

export interface WalkerResult {
  worker: string;
  seed: Seed;
  error: number;
  t: number;
}

export interface WalkerProblem<P> {
  decode(payload: string): P;
  encode(payload: P): string;
  error(payload: P): number;
  jobParams(payload: P, variant: unknown): Record<string, unknown>;
  replay(parent: P, seed: Seed, params: Record<string, unknown>): { payload: P; error: number };
  rootVariants?(payload: P): unknown[];
}

export interface WalkerStore {
  line(id: string): Promise<WalkerLine | null>;
  node(id: string): Promise<WalkerNode | null>;
  addNode(
    input: Omit<WalkerNode, "depth" | "silentWalks" | "tags"> & { tags?: string[] },
  ): Promise<WalkerNode>;
  setLine(id: string, patch: Partial<WalkerLine>): Promise<void>;
  setNodeSilentWalks(id: string, walks: number): Promise<void>;
  tagNode(id: string, tag: string): Promise<void>;
  nodesBelow(identity: string, line: string, maxError: number, excludeTag: string): Promise<WalkerNode[]>;
  event(kind: string, identity: string | null, text: string): Promise<void>;
}

export interface WalkerPool {
  postJob(line: string, payload: string, params: Record<string, unknown>): Promise<{ jobId: string; told: number }>;
  results(jobId: string, since: number): Promise<WalkerResult[]>;
}

export interface WalkerHooks {
  maxChildError(identity: string, parentRef: string | null, parentError: number): number;
  enqueue(node: WalkerNode): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  nodeId(identity: string, parent: string | null, seed: Seed, params: Record<string, unknown>): string;
}

export interface WalkerOptions {
  pollMs: number;
  silentWalks: number;
  failoverMargin: number;
  maxAcceptPerPoll: number;
  rootVariantWalks: number;
}

export const DEFAULT_WALKER: WalkerOptions = {
  pollMs: 2_000,
  silentWalks: 5_000,
  failoverMargin: 50,
  maxAcceptPerPoll: 8,
  rootVariantWalks: 2_000,
};

export class Walker<P> {
  readonly #lineId: string;
  readonly #identity: string;
  readonly #problem: WalkerProblem<P>;
  readonly #store: WalkerStore;
  readonly #pool: WalkerPool;
  readonly #hooks: WalkerHooks;
  readonly #options: WalkerOptions;
  #parent: WalkerNode | null = null;
  #payload: P | null = null;
  #jobId: string | null = null;
  #since = 0;
  #walks = 0;
  #variants: unknown[] = [null];
  #variantIndex = 0;
  #params: Record<string, unknown> = {};
  #stopped = false;

  constructor(options: {
    lineId: string;
    identity: string;
    problem: WalkerProblem<P>;
    store: WalkerStore;
    pool: WalkerPool;
    hooks: WalkerHooks;
    options?: Partial<WalkerOptions>;
  }) {
    this.#lineId = options.lineId;
    this.#identity = options.identity;
    this.#problem = options.problem;
    this.#store = options.store;
    this.#pool = options.pool;
    this.#hooks = options.hooks;
    this.#options = { ...DEFAULT_WALKER, ...options.options };
  }

  stop(): void {
    this.#stopped = true;
  }

  async run(): Promise<void> {
    const line = await this.#store.line(this.#lineId);
    if (!line) return;
    const start = (await this.#store.node(line.tip)) ?? (await this.#store.node(line.start));
    if (!start) return;
    await this.#setParent(start);
    if (line.kind === "root" && this.#problem.rootVariants && this.#payload !== null) {
      const variants = this.#problem.rootVariants(this.#payload);
      this.#variants = variants.length > 0 ? variants : [null];
    }
    while (!this.#stopped) {
      const current = await this.#store.line(this.#lineId);
      if (!current || current.state !== "active") break;
      try {
        if (this.#jobId === null) await this.#post();
        await this.#hooks.sleep(this.#options.pollMs);
        if (this.#jobId === null) continue;
        const results = await this.#pool.results(this.#jobId, this.#since);
        if (results.length > 0) this.#since = Math.max(...results.map((result) => result.t));
        this.#walks += results.length;
        const gained = await this.#ingest(results);
        if (!gained) await this.#afterNoGain(current);
      } catch (error) {
        this.#event("warn", `line ${this.#lineId}: pool: ${String(error)}; retrying`);
        this.#jobId = null;
        await this.#hooks.sleep(10_000);
      }
    }
  }

  #event(kind: string, text: string): void {
    void this.#store.event(kind, this.#identity, text).catch(() => {});
  }

  async #setParent(node: WalkerNode): Promise<void> {
    const payload = this.#problem.decode(node.payload);
    this.#parent = node;
    this.#payload = payload;
    this.#jobId = null;
    this.#walks = node.silentWalks;
  }

  async #limit(): Promise<number> {
    if (!this.#parent) return Number.POSITIVE_INFINITY;
    const line = await this.#store.line(this.#lineId);
    if (line?.kind === "root") {
      return this.#hooks.maxChildError(this.#identity, this.#parent.chainRef, this.#parent.error);
    }
    return this.#parent.error;
  }

  async #post(): Promise<void> {
    if (this.#payload === null || !this.#parent) return;
    const line = await this.#store.line(this.#lineId);
    if (!line) return;
    const variant =
      line.kind === "root"
        ? this.#variants[this.#variantIndex % this.#variants.length]
        : line.variant;
    const params = this.#problem.jobParams(this.#payload, variant);
    const posted = await this.#pool.postJob(this.#lineId, this.#problem.encode(this.#payload), params);
    this.#jobId = posted.jobId;
    this.#since = this.#hooks.now() - 1;
    this.#params = params;
    if (posted.told === 0) {
      this.#event("job", `line ${this.#lineId}: job ${posted.jobId} posted, no rig on the lane yet`);
    }
  }

  async #ingest(results: WalkerResult[]): Promise<boolean> {
    if (!this.#parent || this.#payload === null) return false;
    const line = await this.#store.line(this.#lineId);
    if (!line) return false;
    const limit = await this.#limit();
    const isRoot = line.kind === "root";
    const acceptable = results
      .filter((result) => Number.isFinite(result.error) && (isRoot ? result.error <= limit : result.error < limit))
      .sort((a, b) => a.error - b.error)
      .slice(0, this.#options.maxAcceptPerPoll);
    let bestNew: WalkerNode | null = null;
    for (const result of acceptable) {
      const replay = this.#problem.replay(this.#payload, result.seed, this.#params);
      if (Math.abs(replay.error - result.error) > 1e-9) {
        this.#event(
          "verify",
          `${result.worker} reported ${result.error}, replay ${replay.error}: dropped`,
        );
        continue;
      }
      const id = this.#hooks.nodeId(this.#identity, this.#parent.id, result.seed, this.#params);
      if (await this.#store.node(id)) continue;
      const node = await this.#store.addNode({
        id,
        identity: this.#identity,
        parent: this.#parent.id,
        seed: result.seed,
        params: this.#params,
        error: replay.error,
        line: this.#lineId,
        payload: this.#problem.encode(replay.payload),
        chainRef: null,
      });
      this.#hooks.enqueue(node);
      if (bestNew === null || node.error < bestNew.error) bestNew = node;
    }
    if (bestNew === null) return false;
    const current = await this.#store.line(this.#lineId);
    const tip = current ? await this.#store.node(current.tip) : null;
    if (!tip || bestNew.error < tip.error) {
      await this.#store.setLine(this.#lineId, {
        tip: bestNew.id,
        ...(current?.kind === "root" ? { kind: "walk" } : {}),
      });
      this.#event("gain", `line ${this.#lineId}: ${tip ? tip.error : "-"} -> ${bestNew.error}`);
    }
    await this.#setParent(bestNew);
    return true;
  }

  async #afterNoGain(line: WalkerLine): Promise<void> {
    if (!this.#parent) return;
    await this.#store.setNodeSilentWalks(this.#parent.id, this.#walks);
    if (line.kind === "root") {
      if (this.#walks >= this.#options.rootVariantWalks * (this.#variantIndex + 1) && this.#variants.length > 1) {
        this.#variantIndex += 1;
        this.#jobId = null;
        this.#event("root", `line ${this.#lineId}: variant ${this.#variantIndex % this.#variants.length}`);
      }
      return;
    }
    if (this.#walks < this.#options.silentWalks) return;
    await this.#store.tagNode(this.#parent.id, "silent");
    const tip = await this.#store.node(line.tip);
    if (!tip) return;
    const candidates = await this.#store.nodesBelow(
      this.#identity,
      this.#lineId,
      tip.error + this.#options.failoverMargin,
      "silent",
    );
    if (candidates.length > 0 && candidates[0]) {
      await void this.#store.event(
        "silent",
        this.#identity,
        `line ${this.#lineId}: parent ${this.#parent.id.slice(0, 8)} silent after ${this.#walks} walks`,
      );
      this.#setParent(candidates[0]);
    } else {
      await this.#store.setLine(this.#lineId, { state: "exhausted" });
      await void this.#store.event(
        "silent",
        this.#identity,
        `line ${this.#lineId}: every node within ${this.#options.failoverMargin} is silent: exhausted`,
      );
    }
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function defaultNodeId(
  identity: string,
  parent: string | null,
  seed: Seed,
  params: Record<string, unknown>,
): string {
  return createHash("sha1")
    .update(canonical([identity, parent, seed, params]))
    .digest("hex")
    .slice(0, 16);
}
