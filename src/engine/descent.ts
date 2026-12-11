/**
 * Planner/crafter descent loop.
 *
 * This is the bridge between the prototype's descent brain and production:
 * for an identity it reads the live task, selects a parent, decouples a coupled
 * network or plans a readout improvement, crafts a nonce carrying the design,
 * and submits that child through the provider. Once the provider commits the
 * child, the ordinary provider tree exposes it and the neuron-aware job source
 * can choose it as the next rig parent.
 *
 * Every score comes from the scorer; every nonce comes from a craft hit. The
 * loop never invents a child and never submits a nonce the scorer did not
 * replay.
 */
import { hexToBytes } from "../mining/hash.ts";
import type { AntAnchor, AntContext, AntTaskData } from "../provider/contracts.ts";
import type { ProviderClient } from "../provider/index.ts";
import { identityToPubkey, Net, type Shape, shape } from "../qubic/ann.ts";
import { type CraftHit, QubicCrafter, walkShape } from "../qubic/crafter.ts";
import { QubicDecoupler, type QubicDecouplerShape } from "../qubic/decoupler.ts";
import { QubicPlanner, type QubicProbeRow } from "../qubic/planner.ts";
import { canonicalTaskHash } from "../scoring/canonical.ts";
import type { ScorerHttpClient } from "../scoring/client.ts";
import type { Design, Plan } from "./planner.ts";

export interface DescentOptions {
  client: Pick<
    ProviderClient,
    | "assignments"
    | "context"
    | "anchor"
    | "taskData"
    | "tree"
    | "rootAnn"
    | "parentAnn"
    | "submitSolution"
  >;
  scorer: Pick<ScorerHttpClient, "annShape" | "probe" | "moves" | "changes" | "craft" | "score">;
  maxIdentities?: number;
  concurrency?: number;
  intervalMs?: number;
  craftBudgetMs?: number;
  threads?: number;
  now?: () => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

interface DescentTask {
  seed: string;
  pub: string;
  targets: string;
  shiftLimit: number;
  anchor: string;
  anchorTick: number;
  epoch: number;
  threshold: number;
}

interface ParentPayload {
  ann: string;
  shift: number;
  err: number;
  tick: number;
  index: number;
}

const ROOT_INDEX = 0xffff_ffff;

function bitsToBytes(bits: string): Uint8Array {
  const bytes = new Uint8Array(bits.length);
  for (let i = 0; i < bits.length; i += 1) bytes[i] = bits.charCodeAt(i) === 49 ? 1 : 0;
  return bytes;
}

function nonceHex(length: number, k: number, counter: bigint, salt: bigint): string {
  const bytes = new Uint8Array(32);
  bytes[0] = 1;
  bytes[1] = (2 << 4) | length;
  bytes[2] = k;
  let value = counter;
  for (let i = 0; i < 8; i += 1) {
    bytes[8 + i] = Number(value & 0xffn);
    value >>= 8n;
  }
  value = salt;
  for (let i = 0; i < 8; i += 1) {
    bytes[16 + i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return Buffer.from(bytes).toString("hex");
}

function saltOf(_now: number): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

export class EngineDescent {
  readonly #client: DescentOptions["client"];
  readonly #scorer: DescentOptions["scorer"];
  readonly #maxIdentities: number;
  readonly #concurrency: number;
  readonly #intervalMs: number;
  readonly #craftBudgetMs: number;
  readonly #threads: number;
  readonly #now: () => number;
  readonly #log: (event: string, fields: Record<string, unknown>) => void;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running = false;
  #busy = false;

  constructor(options: DescentOptions) {
    this.#client = options.client;
    this.#scorer = options.scorer;
    this.#maxIdentities = options.maxIdentities ?? 2;
    this.#concurrency = options.concurrency ?? 2;
    this.#intervalMs = options.intervalMs ?? 60_000;
    this.#craftBudgetMs = options.craftBudgetMs ?? 5_000;
    this.#threads = options.threads ?? 1;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(1_000);
  }

  stop(): void {
    this.#running = false;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #schedule(delay: number): void {
    if (!this.#running) return;
    this.#timer = setTimeout(() => {
      void this.#tick().finally(() => this.#schedule(this.#intervalMs));
    }, delay);
  }

  async #tick(): Promise<void> {
    if (!this.#running || this.#busy) return;
    this.#busy = true;
    try {
      const assignments = await this.#client.assignments();
      if (assignments.notModified) return;
      const seeds = (assignments.data.seeds ?? [])
        .filter((seed) => seed.live && seed.shouldMineFor)
        .sort((left, right) => {
          if (left.priority !== right.priority) return left.priority - right.priority;
          if (left.qualified !== right.qualified) return left.qualified ? -1 : 1;
          return right.effectiveBcScore - left.effectiveBcScore;
        })
        .slice(0, this.#maxIdentities);
      let next = 0;
      const worker = async () => {
        while (this.#running) {
          const seed = seeds[next];
          next += 1;
          if (seed === undefined) return;
          try {
            await this.step(seed.identity);
          } catch (error) {
            this.#log("engine_descent_failed", {
              identity: seed.identity,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(this.#concurrency, seeds.length) }, () => worker()),
      );
    } catch (error) {
      this.#log("engine_descent_unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.#busy = false;
    }
  }

  async step(identity: string): Promise<"submitted" | "no_design" | "not_mining"> {
    const contextResponse = await this.#client.context();
    if (contextResponse.notModified) return "not_mining";
    const context: AntContext = contextResponse.data;
    if (context.phase?.name !== "mining") return "not_mining";
    const anchor: AntAnchor = await this.#client.anchor();
    if (anchor.status !== "ok" || anchor.tick === undefined || anchor.digest === undefined) {
      return "not_mining";
    }
    const taskData: AntTaskData = await this.#client.taskData(anchor.tick);
    if (!taskData.valid || taskData.targets === undefined || taskData.shiftLimit === undefined) {
      return "not_mining";
    }
    const task: DescentTask = {
      seed: context.spectrumDigest,
      pub: identityToPubkey(identity),
      targets: taskData.targets,
      shiftLimit: taskData.shiftLimit,
      anchor: anchor.digest,
      anchorTick: anchor.tick,
      epoch: context.epoch,
      threshold: context.threshold,
    };
    this.#log("engine_descent_stage", { identity, stage: "parent" });
    const parent = await this.#selectParent(identity, task);
    if (parent === null) return "no_design";
    this.#log("engine_descent_stage", { identity, stage: "shape" });
    const parentShape = await this.#shape(task, parent.ann);
    this.#log("engine_descent_stage", { identity, stage: "designs" });
    let designs = await this.#designs(task, parent, parentShape);
    let workParent = parent;
    if (designs.length === 0 && parent.tick !== 0) {
      const root = await this.#rootParent(identity);
      if (root !== null) {
        workParent = root;
        designs = await this.#designs(task, root, await this.#shape(task, root.ann));
      }
    }
    if (designs.length === 0) return "no_design";
    this.#log("engine_descent_stage", { identity, stage: "craft" });
    for (const design of designs.slice(0, 3)) {
      const child = await this.#craftChild(task, workParent, design);
      if (child === null) continue;
      await this.#submit(identity, context.epoch, workParent, task, child);
      return "submitted";
    }
    return "no_design";
  }

  async #rootParent(identity: string): Promise<ParentPayload | null> {
    const root = await this.#client.rootAnn(identity);
    if (root.status !== "ok") return null;
    return {
      ann: root.annHex,
      shift: root.rootRecordShift,
      err: root.rootRecordScore,
      tick: 0,
      index: ROOT_INDEX,
    };
  }

  async #selectParent(identity: string, task: DescentTask): Promise<ParentPayload | null> {
    let nodes: { selfTick: number; selfIndex: number; score: number; shift: number }[] = [];
    try {
      let cursor: number | undefined;
      for (let page = 0; page < 3; page += 1) {
        const response = await this.#client.tree(
          identity,
          cursor === undefined ? undefined : { cursor },
        );
        if (response.notModified) break;
        nodes.push(...(response.data.nodes ?? []));
        if (response.data.nextCursor === null) break;
        cursor = response.data.nextCursor;
      }
    } catch {
      nodes = [];
    }
    nodes = nodes
      .filter((node) => node.shift <= task.shiftLimit)
      .sort((a, b) => a.score - 100_000 * a.shift - (b.score - 100_000 * b.shift));
    let coupledFallback: ParentPayload | null = null;
    for (const node of nodes.slice(0, 6)) {
      try {
        const parent = await this.#client.parentAnn(node.selfTick, node.selfIndex);
        if (parent.status !== "ok" || parent.annHex === undefined) continue;
        const candidate = {
          ann: parent.annHex,
          shift: node.shift,
          err: node.score,
          tick: node.selfTick,
          index: node.selfIndex,
        };
        const structure = await this.#shape(task, candidate.ann);
        if (!structure.coupled) return candidate;
        if (coupledFallback === null && structure.readers.length > 0) {
          coupledFallback = candidate;
        }
      } catch {
        // Try the next candidate.
      }
    }
    if (coupledFallback !== null) return coupledFallback;
    const root = await this.#client.rootAnn(identity);
    if (root.status !== "ok") return null;
    return {
      ann: root.annHex,
      shift: root.rootRecordShift,
      err: root.rootRecordScore,
      tick: 0,
      index: ROOT_INDEX,
    };
  }

  async #shape(task: DescentTask, ann: string): Promise<Shape> {
    const info = await this.#scorer.annShape(
      { seed: hexToBytes(task.seed), deadlineMs: 5_000 },
      hexToBytes(ann),
    );
    return shape(new Net(hexToBytes(ann), 1024), info.control, info.output);
  }

  async #designs(task: DescentTask, parent: ParentPayload, structure: Shape): Promise<Design[]> {
    if (!structure.coupled) {
      const planner = new QubicPlanner({
        scorer: this.#plannerScorer(),
        shape: async (ann) => {
          const s = await this.#shape(task, ann);
          return { coupled: s.coupled, free: s.free };
        },
        task,
        threads: this.#threads,
      });
      const plan: Plan = await planner.plan("engine", parent, this.#craftBudgetMs);
      return plan.steps.slice(0, 1);
    }
    const decoupler = new QubicDecoupler({
      scorer: this.#decouplerScorer(structure),
      shape: () => this.#decouplerShape(structure),
      task,
      compensate: true,
    });
    const designs = await decoupler.designs(parent, 3);
    if (structure.readers.length > 1) {
      designs.push({
        kind: "cutset",
        moves: structure.readers.map((slot) => [slot, 0] as const),
        predictedError: null,
        note: "cut all readers",
      });
    }
    return designs;
  }

  #decouplerShape(structure: Shape): QubicDecouplerShape {
    return {
      coupled: structure.coupled,
      core: structure.core,
      readers: structure.readers,
      output: -1,
    };
  }

  #plannerScorer() {
    return {
      probe: async (query: {
        task: DescentTask;
        ann: string;
        shift: number;
        slots: "cone" | readonly number[];
        readoutOnly?: boolean;
        threads?: number;
      }): Promise<readonly QubicProbeRow[]> => {
        const rows = await this.#scorer.probe(
          { seed: hexToBytes(query.task.seed), deadlineMs: 30_000 },
          {
            shiftLimit: query.task.shiftLimit,
            targets: bitsToBytes(query.task.targets),
            parent: { ann: hexToBytes(query.ann), shift: query.shift },
            ...(query.slots === "cone" ? { cone: true } : { slots: query.slots }),
            readoutOnly: true,
            ...(query.threads === undefined ? {} : { threads: query.threads }),
          },
        );
        return rows;
      },
      moves: async (query: {
        task: DescentTask;
        ann: string;
        shift: number;
        moves: readonly (readonly [number, number])[];
      }) => {
        const result = await this.#scorer.moves(
          { seed: hexToBytes(query.task.seed), deadlineMs: 30_000 },
          {
            shiftLimit: query.task.shiftLimit,
            targets: bitsToBytes(query.task.targets),
            parent: { ann: hexToBytes(query.ann), shift: query.shift },
            moves: query.moves.slice(0, 64).map(([slot, target]) => ({ slot, target })),
          },
        );
        return {
          error: result.error,
          shift: result.shift,
          ann: Buffer.from(result.ann).toString("hex"),
        };
      },
    };
  }

  #decouplerScorer(structure: Shape) {
    return {
      probe: async (
        queryTask: DescentTask,
        ann: string,
        shift: number,
        slots: "cone" | readonly number[],
        options?: { readoutOnly?: boolean; threads?: number },
      ) => {
        const rows = await this.#scorer.probe(
          { seed: hexToBytes(queryTask.seed), deadlineMs: 30_000 },
          {
            shiftLimit: queryTask.shiftLimit,
            targets: bitsToBytes(queryTask.targets),
            parent: { ann: hexToBytes(ann), shift },
            ...(slots === "cone"
              ? { cone: true }
              : {
                  moves: slots
                    .flatMap((slot) =>
                      [...structure.core].slice(0, 32).map((target) => ({ slot, target })),
                    )
                    .slice(0, 64),
                }),
            ...(options?.readoutOnly === undefined ? {} : { readoutOnly: options.readoutOnly }),
            ...(options?.threads === undefined ? {} : { threads: options.threads }),
          },
        );
        return rows;
      },
      moves: async (
        queryTask: DescentTask,
        ann: string,
        shift: number,
        moves: readonly (readonly [number, number])[],
      ) => {
        const result = await this.#scorer.moves(
          { seed: hexToBytes(queryTask.seed), deadlineMs: 30_000 },
          {
            shiftLimit: queryTask.shiftLimit,
            targets: bitsToBytes(queryTask.targets),
            parent: { ann: hexToBytes(ann), shift },
            moves: moves.slice(0, 64).map(([slot, target]) => ({ slot, target })),
          },
        );
        return {
          error: result.error,
          shift: result.shift,
          ann: Buffer.from(result.ann).toString("hex"),
        };
      },
    };
  }

  async #craftChild(
    task: DescentTask,
    parent: ParentPayload,
    design: Design,
  ): Promise<{ nonce: string; error: number } | null> {
    const crafter = new QubicCrafter(
      {
        craft: async (query) => {
          const result = await this.#scorer.craft(
            { seed: hexToBytes(query.task.seed), deadlineMs: 30_000 },
            {
              publicKey: hexToBytes(query.task.pub),
              anchorDigest: hexToBytes(query.task.anchor ?? ""),
              ann: hexToBytes(query.ann),
              l: query.L,
              k: query.K,
              spec: query.spec,
              salt: BigInt(query.salt),
              want: query.want,
              maxTries: BigInt(query.maxTries),
              threads: query.threads,
            },
          );
          return result.hits.map((hit: { counter: bigint; k: number }): CraftHit => hit);
        },
      },
      { want: 2, chunkTries: 100_000, threads: this.#threads },
      this.#now,
    );
    const salt = saltOf(this.#now());
    const seeds = await crafter.craft(parent, design, { ...task, salt }, this.#craftBudgetMs);
    const seed = seeds[0];
    if (seed === undefined) return null;
    const { L, K, counter } = walkShape(seed);
    const nonce = nonceHex(L, K, BigInt(counter), salt);
    const targets = bitsToBytes(task.targets);
    const descriptor = {
      task_id: `engine-${task.anchorTick}-${task.pub.slice(0, 8)}`,
      epoch: task.epoch,
      mining_seed: hexToBytes(task.seed),
      anchor_tick_digest: hexToBytes(task.anchor),
      shift_limit: task.shiftLimit,
      max_mutations: 255,
      targets,
    };
    const scored = await this.#scorer.score({
      schema: 1,
      request_id: crypto.randomUUID(),
      algorithm: "bpp9000",
      task: { ...descriptor, task_hash: canonicalTaskHash(descriptor) },
      parent: { ann: hexToBytes(parent.ann), shift: parent.shift },
      public_key: hexToBytes(task.pub),
      nonce: hexToBytes(nonce),
      deadline_ms: 30_000,
    });
    if (scored.status !== "scored" || scored.score === undefined) return null;
    if (scored.score > task.threshold) return null;
    if (scored.score >= parent.err) return null;
    return { nonce, error: scored.score };
  }

  async #submit(
    identity: string,
    epoch: number,
    parent: ParentPayload,
    task: DescentTask,
    child: { nonce: string; error: number },
  ): Promise<void> {
    const verdict = await this.#client.submitSolution({
      epoch,
      identity,
      parentTick: parent.tick,
      parentIndex: parent.index,
      anchorTick: task.anchorTick,
      claimedScore: child.error,
      nonce: child.nonce,
    });
    this.#log("engine_descent_submitted", {
      identity,
      parentTick: parent.tick,
      parentIndex: parent.index,
      score: child.error,
      status: verdict.status,
      verdict: verdict.verdict,
    });
  }
}
