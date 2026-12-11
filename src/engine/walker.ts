/**
 * Line walker and line runtime, ported from the pool-engine prototype.
 *
 * A line owns a logical lane and a current tip. The walker posts one job whose
 * parent is the line's walking node, reads results, replays every promising
 * seed through the problem, records verified children and moves to the best
 * one. It never trusts a worker's score.
 *
 * Line kinds:
 *   "walk" - descend from a node already on the chain (the normal case)
 *   "root" - search from the identity's root for a first child the chain
 *            accepts (`maxChildError`), cycling root job variants
 *
 * Parent per line: the node a line walks from is kept per line and is not
 * necessarily the tip (silent failover moves to an older node). The line
 * runtime exposes that parent so a job adapter can build a job that extends it.
 *
 * Silent parents: a parent that runs `silentWalks` walks without an improvement
 * is tagged silent and the walker fails over to the next-best node on its line
 * within `failoverMargin` of the tip. With no candidate left the line is marked
 * "exhausted" and the stall doctor decides what happens next.
 */
import { createHash } from "node:crypto";
import type { LineKind, LineParent, LineState } from "./types.ts";

export type Seed = number | string;

/** A hook may answer synchronously or through the async scorer. */
export type Awaitable<T> = T | Promise<T>;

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
  kind: LineKind;
  start: string;
  tip: string;
  state: LineState;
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
  /**
   * Rebuild a result's child exactly as the network's scorer does. Anything a
   * rig reports is only a claim until this agrees.
   */
  replay(
    parent: P,
    seed: Seed,
    params: Record<string, unknown>,
  ): Awaitable<{ payload: P; error: number }>;
  /**
   * What a rig needs to extend this payload: the parent ANN, its shift and the
   * score it claims. Adapters without a rig-facing representation omit it.
   */
  parentInfo?(payload: P): LineParent | null;
  /** Job variants a root search cycles through; empty means plain walks only. */
  rootVariants?(payload: P): Awaitable<unknown[]>;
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
  nodesBelow(
    identity: string,
    line: string,
    maxError: number,
    excludeTag: string,
  ): Promise<WalkerNode[]>;
  event(kind: string, identity: string | null, text: string): Promise<void>;
}

/** The store a line runtime reconciles: active lines plus line creation. */
export interface LineStore extends WalkerStore {
  addLine(input: {
    id: string;
    identity: string;
    kind: LineKind;
    start: string;
    variant: unknown;
    note?: string;
  }): Promise<WalkerLine>;
  /** Active lines only; `Walker.run` re-reads each line for its own state. */
  lines(identity?: string): Promise<WalkerLine[]>;
  /** Every line ever created for the identity, retired ones included. */
  countLines?(identity: string): Promise<number>;
}

export interface WalkerPool {
  postJob(
    line: string,
    payload: string,
    params: Record<string, unknown>,
  ): Promise<{ jobId: string; told: number }>;
  results(jobId: string, since: number): Promise<WalkerResult[]>;
  /** Release a lane a retired line no longer uses. */
  drop?(line: string): Awaitable<void>;
}

export interface WalkerHooks {
  maxChildError(identity: string, parentRef: string | null, parentError: number): number;
  enqueue(node: WalkerNode): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  nodeId(
    identity: string,
    parent: string | null,
    seed: Seed,
    params: Record<string, unknown>,
  ): string;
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

/** The line's walking parent as a job adapter consumes it. */
export interface LineView<P> {
  line: WalkerLine;
  /** The node the line walks from now; after silent failover this is not the tip. */
  node: WalkerNode;
  payload: P;
  /** Params of the line's current job (salt, arms, cut ...). */
  params: Record<string, unknown>;
  /** The line's best verified error, which is what a job must beat. */
  tipError: number | null;
  /** Present when the problem can name the rig-visible parent. */
  parent: LineParent | null;
}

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

  /** The walking parent; null until `open()` has read the line. */
  get parent(): WalkerNode | null {
    return this.#parent;
  }

  get payload(): P | null {
    return this.#payload;
  }

  get params(): Record<string, unknown> {
    return this.#params;
  }

  stop(): void {
    this.#stopped = true;
  }

  /** Load the line's walking parent. Returns false when the line has no node. */
  async open(): Promise<boolean> {
    if (this.#parent) return true;
    const line = await this.#store.line(this.#lineId);
    if (!line) return false;
    const start = (await this.#store.node(line.tip)) ?? (await this.#store.node(line.start));
    if (!start) {
      this.#event("warn", `line ${this.#lineId}: no start node; not walking`);
      return false;
    }
    await this.#setParent(start);
    if (line.kind === "root" && this.#problem.rootVariants && this.#payload !== null) {
      const variants = await this.#problem.rootVariants(this.#payload);
      this.#variants = variants.length > 0 ? variants : [null];
    }
    return true;
  }

  async run(): Promise<void> {
    if (!(await this.open())) return;
    while (!this.#stopped) {
      const current = await this.#store.line(this.#lineId);
      if (current?.state !== "active") break;
      try {
        if (this.#jobId === null) await this.post();
        await this.#hooks.sleep(this.#options.pollMs);
        if (this.#jobId === null) continue;
        const results = await this.#pool.results(this.#jobId, this.#since);
        if (results.length > 0) this.#since = Math.max(...results.map((result) => result.t));
        this.#walks += results.length;
        const gained = await this.ingest(results);
        if (!gained) await this.afterNoGain(current);
      } catch (error) {
        // A failed diagnostic write must not end the walker: the retry is the point.
        try {
          await this.#store.event(
            "warn",
            this.#identity,
            `line ${this.#lineId}: pool: ${String(error)}; retrying`,
          );
        } catch {
          // The pool retry below is what matters.
        }
        this.#jobId = null;
        await this.#hooks.sleep(10_000);
      }
    }
  }

  /** Post the line's job for its current parent and variant. */
  async post(): Promise<void> {
    if (this.#payload === null || !this.#parent) return;
    const line = await this.#store.line(this.#lineId);
    if (!line) return;
    const variants = this.#variants.length > 0 ? this.#variants : [null];
    const variant =
      line.kind === "root" ? variants[this.#variantIndex % variants.length] : line.variant;
    const params = this.#problem.jobParams(this.#payload, variant);
    const posted = await this.#pool.postJob(
      this.#lineId,
      this.#problem.encode(this.#payload),
      params,
    );
    this.#jobId = posted.jobId;
    this.#since = this.#hooks.now() - 1;
    this.#params = params;
    if (posted.told === 0) {
      this.#event(
        "job",
        `line ${this.#lineId}: job ${posted.jobId} posted, no rig on the lane yet`,
      );
    }
  }

  /**
   * Replay and record every acceptable result. Returns true when at least one
   * verified child was added; the caller then decides on failover.
   */
  async ingest(results: WalkerResult[]): Promise<boolean> {
    const parent = this.#parent;
    const payload = this.#payload;
    if (!parent || payload === null) return false;
    const line = await this.#store.line(this.#lineId);
    if (!line) return false;
    const limit = await this.#limit();
    const isRoot = line.kind === "root";
    const acceptable = results
      .filter(
        (result) =>
          Number.isFinite(result.error) && (isRoot ? result.error <= limit : result.error < limit),
      )
      .sort((a, b) => a.error - b.error)
      .slice(0, this.#options.maxAcceptPerPoll);
    let bestNew: WalkerNode | null = null;
    for (const result of acceptable) {
      let replay: { payload: P; error: number };
      try {
        replay = await this.#problem.replay(payload, result.seed, this.#params);
      } catch (error) {
        this.#event("verify", `${result.worker} replay failed: ${String(error)}; dropped`);
        continue;
      }
      if (Math.abs(replay.error - result.error) > 1e-9) {
        this.#event(
          "verify",
          `${result.worker} reported ${result.error}, replay ${replay.error}: dropped`,
        );
        continue;
      }
      const id = this.#hooks.nodeId(this.#identity, parent.id, result.seed, this.#params);
      if (await this.#store.node(id)) continue;
      const node = await this.#store.addNode({
        id,
        identity: this.#identity,
        parent: parent.id,
        seed: result.seed,
        params: this.#params,
        error: replay.error,
        line: this.#lineId,
        payload: this.#problem.encode(replay.payload),
        chainRef: null,
      });
      this.#enqueue(node);
      if (bestNew === null || node.error < bestNew.error) bestNew = node;
    }
    if (bestNew === null) return false;
    const current = await this.#store.line(this.#lineId);
    const tip = current ? await this.#store.node(current.tip) : null;
    if (!tip || bestNew.error < tip.error) {
      await this.#store.setLine(this.#lineId, {
        tip: bestNew.id,
        // First child the root accepts: the root line becomes a normal walk line.
        ...(current?.kind === "root" ? { kind: "walk" as const } : {}),
      });
      this.#event("gain", `line ${this.#lineId}: ${tip ? tip.error : "-"} -> ${bestNew.error}`);
    }
    await this.#setParent(bestNew);
    return true;
  }

  /**
   * One poll without a gain: count the parent's silent walks, cycle root
   * variants, or fail over to the next non-silent node and exhaust the line.
   */
  async afterNoGain(line?: WalkerLine): Promise<void> {
    const parent = this.#parent;
    if (!parent) return;
    await this.#store.setNodeSilentWalks(parent.id, this.#walks);
    const current = line ?? (await this.#store.line(this.#lineId));
    if (!current) return;
    if (current.kind === "root") {
      const period = this.#options.rootVariantWalks;
      if (this.#walks >= period * (this.#variantIndex + 1) && this.#variants.length > 1) {
        this.#variantIndex += 1;
        this.#jobId = null;
        this.#event(
          "root",
          `line ${this.#lineId}: variant ${this.#variantIndex % this.#variants.length}`,
        );
      }
      return;
    }
    if (this.#walks < this.#options.silentWalks) return;
    await this.#store.tagNode(parent.id, "silent");
    const tip = await this.#store.node(current.tip);
    if (!tip) return;
    const candidates = await this.#store.nodesBelow(
      this.#identity,
      this.#lineId,
      tip.error + this.#options.failoverMargin,
      "silent",
    );
    const next = candidates[0];
    if (next) {
      await this.#store.event(
        "silent",
        this.#identity,
        `line ${this.#lineId}: parent ${parent.id.slice(0, 8)} (${parent.error}) silent after ${this.#walks} walks: ` +
          `walking ${next.id.slice(0, 8)} (${next.error})`,
      );
      await this.#setParent(next);
      return;
    }
    await this.#store.setLine(this.#lineId, { state: "exhausted" });
    await this.#store.event(
      "silent",
      this.#identity,
      `line ${this.#lineId}: every node within ${this.#options.failoverMargin} of the tip is silent: line exhausted`,
    );
  }

  #enqueue(node: WalkerNode): void {
    try {
      this.#hooks.enqueue(node);
    } catch (error) {
      this.#event(
        "warn",
        `line ${this.#lineId}: enqueue ${node.id.slice(0, 8)} failed: ${String(error)}`,
      );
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
}

/** Line id sequence, matching the prototype's `<identity>-<kind><n>`. */
export function lineId(identity: string, kind: LineKind, sequence: number): string {
  return `${identity}-${kind}${sequence}`;
}

export interface LineCapEntry {
  id: string;
  tipError: number | null;
}

/**
 * Ids to retire when an identity has more than `max` active lines. Best tip
 * first; ties keep the newer line (the input is oldest first).
 */
export function overCap(lines: LineCapEntry[], max: number): string[] {
  const keep = Math.max(0, max);
  if (lines.length <= keep) return [];
  const error = (line: LineCapEntry): number =>
    line.tipError === null || !Number.isFinite(line.tipError)
      ? Number.POSITIVE_INFINITY
      : line.tipError;
  return lines
    .map((line, index) => ({ line, index }))
    .sort((left, right) => error(left.line) - error(right.line) || right.index - left.index)
    .slice(keep)
    .map((entry) => entry.line.id);
}

export interface LineRuntimeOptions {
  maxLinesPerIdentity: number;
  walker?: Partial<WalkerOptions>;
  /**
   * Which line the identity's single worker session walks. One rig has one
   * GPP session and one active job, so only one line per identity posts a job;
   * the allocator supplies the choice. Return null when the identity has no
   * worker this tick. Default: the best tip.
   */
  served?(identity: string, lines: LineCapEntry[]): Awaitable<string | null>;
}

interface RuntimeEntry<P> {
  walker: Walker<P>;
  done: boolean;
}

/**
 * Supervises one walker per active line, caps lines per identity, retires the
 * worst lines and releases their lanes. The composition owns the cadence:
 * call `sync()` every few seconds.
 */
export class LineRuntime<P> {
  readonly #problem: WalkerProblem<P>;
  readonly #store: LineStore;
  readonly #pool: WalkerPool;
  readonly #hooks: WalkerHooks;
  readonly #options: LineRuntimeOptions;
  readonly #entries = new Map<string, RuntimeEntry<P>>();
  readonly #lanes = new Set<string>();
  #stopped = false;

  constructor(options: {
    problem: WalkerProblem<P>;
    store: LineStore;
    pool: WalkerPool;
    hooks: WalkerHooks;
    options?: Partial<LineRuntimeOptions>;
  }) {
    this.#problem = options.problem;
    this.#store = options.store;
    this.#pool = options.pool;
    this.#hooks = options.hooks;
    this.#options = { maxLinesPerIdentity: 4, ...options.options };
  }

  /** Ids of the lines whose walkers this runtime is running. */
  running(): string[] {
    return [...this.#entries.keys()];
  }

  /**
   * Create a line from `start` and cap the identity's active lines. The walker
   * starts on the next `sync()`.
   */
  async add(
    identity: string,
    kind: LineKind,
    start: string,
    variant: unknown = null,
    note = "",
  ): Promise<WalkerLine> {
    const sequence = (await this.#count(identity)) + 1;
    const id = lineId(identity, kind, sequence);
    const line = await this.#store.addLine({ id, identity, kind, start, variant, note });
    const node = await this.#store.node(start);
    await this.#store.event(
      "line",
      identity,
      `new ${kind} line ${id} from ${start.slice(0, 8)} ` +
        `(${node ? node.error : "missing"})${note ? `: ${note}` : ""}`,
    );
    await this.#cap(identity);
    return line;
  }

  async retire(id: string, why: string): Promise<void> {
    const line = await this.#store.line(id);
    if (!line) return;
    await this.#store.setLine(id, { state: "retired", note: why });
    await this.#store.event("line", line.identity, `line ${id} retired: ${why}`);
  }

  /** The line's current walking parent, live when its walker is running. */
  async view(id: string): Promise<LineView<P> | null> {
    const line = await this.#store.line(id);
    if (!line) return null;
    const entry = this.#entries.get(id);
    const live = entry && !entry.done ? entry.walker : null;
    const node =
      live?.parent ?? (await this.#store.node(line.tip)) ?? (await this.#store.node(line.start));
    if (!node) return null;
    const livePayload = live ? live.payload : null;
    const payload: P = livePayload === null ? this.#problem.decode(node.payload) : livePayload;
    const params = live?.parent ? live.params : this.#problem.jobParams(payload, line.variant);
    const tipNode = line.tip === node.id ? node : await this.#store.node(line.tip);
    return {
      line,
      node,
      payload,
      params,
      tipError: tipNode ? tipNode.error : null,
      parent: this.#problem.parentInfo?.(payload) ?? null,
    };
  }

  /**
   * The line the identity's worker session walks right now, with its parent.
   * A job adapter builds the session's job from this view.
   */
  async served(identity: string): Promise<LineView<P> | null> {
    const line = await this.#servedLine(await this.#rated(identity));
    return line ? this.view(line.id) : null;
  }

  /**
   * Reconcile walkers with the store: start new active lines, stop and release
   * lanes for lines that are no longer active, restart a walker that died on a
   * line that is still active.
   */
  async sync(): Promise<void> {
    if (this.#stopped) return;
    const active = await this.#store.lines();
    const served: WalkerLine[] = [];
    const byIdentity = new Map<string, WalkerLine[]>();
    for (const line of active) {
      const group = byIdentity.get(line.identity) ?? [];
      group.push(line);
      byIdentity.set(line.identity, group);
    }
    for (const group of byIdentity.values()) {
      const chosen = await this.#servedLine(await this.#rate(group));
      if (chosen) served.push(chosen);
    }
    const servedIds = new Set(served.map((line) => line.id));
    // One session per identity: a line that is no longer served releases its lane.
    for (const id of [...this.#lanes]) {
      if (servedIds.has(id)) continue;
      this.#entries.get(id)?.walker.stop();
      await this.#pool.drop?.(id);
      this.#lanes.delete(id);
    }
    for (const line of served) {
      const entry = this.#entries.get(line.id);
      if (entry && !entry.done) continue;
      if (entry?.done) this.#entries.delete(line.id);
      this.#start(line);
    }
  }

  /** Stop supervising and ask every walker to finish after its current poll. */
  async stop(): Promise<void> {
    this.#stopped = true;
    for (const entry of this.#entries.values()) entry.walker.stop();
  }

  async #rate(lines: WalkerLine[]): Promise<{ line: WalkerLine; tipError: number | null }[]> {
    return Promise.all(
      lines.map(async (line) => ({
        line,
        tipError: (await this.#store.node(line.tip))?.error ?? null,
      })),
    );
  }

  async #rated(identity: string): Promise<{ line: WalkerLine; tipError: number | null }[]> {
    return this.#rate(await this.#store.lines(identity));
  }

  async #servedLine(
    rated: { line: WalkerLine; tipError: number | null }[],
  ): Promise<WalkerLine | null> {
    const first = rated[0];
    if (!first) return null;
    const identity = first.line.identity;
    if (this.#options.served) {
      const choice = await this.#options.served(
        identity,
        rated.map((entry) => ({ id: entry.line.id, tipError: entry.tipError })),
      );
      return rated.find((entry) => entry.line.id === choice)?.line ?? null;
    }
    const error = (entry: { tipError: number | null }): number =>
      entry.tipError === null || !Number.isFinite(entry.tipError)
        ? Number.POSITIVE_INFINITY
        : entry.tipError;
    let best = first;
    for (const entry of rated) {
      if (error(entry) < error(best)) best = entry;
    }
    return best.line;
  }

  async #cap(identity: string): Promise<void> {
    const active = await this.#store.lines(identity);
    if (active.length <= this.#options.maxLinesPerIdentity) return;
    const rated = await Promise.all(
      active.map(async (line) => ({
        id: line.id,
        tipError: (await this.#store.node(line.tip))?.error ?? null,
      })),
    );
    for (const id of overCap(rated, this.#options.maxLinesPerIdentity)) {
      await this.retire(id, "over the per-identity line cap");
    }
  }

  async #count(identity: string): Promise<number> {
    if (this.#store.countLines) return this.#store.countLines(identity);
    return (await this.#store.lines(identity)).length;
  }

  #start(line: WalkerLine): void {
    const walker = new Walker<P>({
      lineId: line.id,
      identity: line.identity,
      problem: this.#problem,
      store: this.#store,
      pool: this.#pool,
      hooks: this.#hooks,
      ...(this.#options.walker === undefined ? {} : { options: this.#options.walker }),
    });
    const entry: RuntimeEntry<P> = { walker, done: false };
    this.#entries.set(line.id, entry);
    this.#lanes.add(line.id);
    void walker
      .run()
      .catch((error: unknown) => {
        this.#event(
          "crash",
          line.identity,
          `walker ${line.id}: ${error instanceof Error ? error.message : String(error)}; restarting`,
        );
      })
      .finally(() => {
        entry.done = true;
        if (this.#entries.get(line.id) === entry) this.#entries.delete(line.id);
      });
  }

  #event(kind: string, identity: string | null, text: string): void {
    void this.#store.event(kind, identity, text).catch(() => {});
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
