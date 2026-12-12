import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  applyOnchainRecord,
  beatsRecord,
  type RecordGate,
  readRecordGate,
} from "../jobs/record.ts";
import { bytesToHex, sha256Hex } from "../mining/hash.ts";
import type { ProviderClient } from "../provider/index.ts";
import { shapeAnn } from "./ann.ts";
import { proposeDesigns, proposeRootDesign } from "./design.ts";
import { craftSpec, randomSalt, walkNonce } from "./nonce.ts";
import { descentAttempts } from "./schema.ts";
import { buildDescentTask, scoreRequest } from "./task.ts";
import type {
  DescentDesign,
  DescentParent,
  DescentScorer,
  DescentSeed,
  DescentShape,
  DescentTask,
  DescentTreeNode,
} from "./types.ts";

export interface DescentWorkerOptions {
  client: ProviderClient;
  scorer: DescentScorer;
  database: Db;
  /** Delay between runs; the runtime only starts the worker when enabled. */
  intervalMs: number;
  /** Optional provider identities to restrict the round-robin to. */
  identities?: readonly string[];
  maxDesigns: number;
  clock?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export type DescentRunResult =
  | { status: "skipped"; reason: string }
  | {
      status: "submitted";
      identity: string;
      epoch: number;
      designKind: string;
      designHash: string;
      providerReference: string;
      providerStatus: string;
      claimedScore: number;
      claimedShift: number;
      onchain: boolean;
      recordAdvanced: boolean;
    };

const CRAFT_WANT = 2;
const CRAFT_MAX_TRIES = 100_000n;
const CRAFT_THREADS = 1;
const NONCE_L = 1;
const NONCE_K = 0;
const RECEIPT_POLL_ATTEMPTS = 3;
const RECEIPT_POLL_DELAY_MS = 500;

function defaultSleep(milliseconds: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, milliseconds);
  return promise;
}

function defaultLog(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

function hexDigest(value: string | undefined): Uint8Array | null {
  if (value === undefined || value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value)) {
    return null;
  }
  return new Uint8Array(Buffer.from(value, "hex"));
}

function decodePublicKey(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const bytes = new Uint8Array(Buffer.from(value, "base64"));
  return bytes.byteLength === 32 ? bytes : null;
}

/** Best provider tree node: highest shift, then lowest score; never the virtual root. */
export function selectParentNode(
  nodes: readonly DescentTreeNode[],
  shiftLimit: number,
): DescentTreeNode | null {
  let best: DescentTreeNode | null = null;
  for (const node of nodes) {
    if (node.depth < 1) continue;
    if (node.shift > shiftLimit) continue;
    if (
      best === null ||
      node.shift > best.shift ||
      (node.shift === best.shift && node.score < best.score)
    ) {
      best = node;
    }
  }
  return best;
}

/** Stable identity of a design within an epoch, used by the attempt uniqueness key. */
export function designHash(
  design: DescentDesign,
  parent?: { tick: number; index: number },
): string {
  const canonical = JSON.stringify({
    kind: design.kind,
    moves: design.moves.map((move) => ({ slot: move.slot, target: move.target })),
    ...(parent === undefined ? {} : { parentTick: parent.tick, parentIndex: parent.index }),
  });
  return sha256Hex(new TextEncoder().encode(canonical));
}

function passesRecordGate(
  gate: RecordGate,
  candidate: { shift: number; error: number | bigint },
): boolean {
  if (gate.tuple === null) return true;
  return beatsRecord(
    { shift: candidate.shift, error: BigInt(candidate.error) },
    { shift: gate.tuple.shift, error: gate.tuple.error },
  );
}

function beatsParent(candidate: { score: number; shift: number }, parent: DescentParent): boolean {
  return (
    candidate.shift > parent.shift ||
    (candidate.shift === parent.shift && candidate.score < parent.score)
  );
}

/**
 * One sequential descent pass: read the provider state, propose at most one
 * scored design that beats the parent and the record, craft a nonce for it,
 * resolve the attempt row, submit once and reconcile an on-chain receipt.
 *
 * Nothing is submitted unless the scorer replayed it above the parent.
 */
export class DescentWorker {
  readonly #client: ProviderClient;
  readonly #scorer: DescentScorer;
  readonly #database: Db;
  readonly #intervalMs: number;
  readonly #identities: ReadonlySet<string> | null;
  readonly #maxDesigns: number;
  readonly #clock: () => number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #log: (event: string, fields: Record<string, unknown>) => void;
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;
  #cursor = 0;
  #stopped = false;

  constructor(options: DescentWorkerOptions) {
    this.#client = options.client;
    this.#scorer = options.scorer;
    this.#database = options.database;
    this.#intervalMs = options.intervalMs;
    this.#identities =
      options.identities && options.identities.length > 0 ? new Set(options.identities) : null;
    this.#maxDesigns = options.maxDesigns;
    this.#clock = options.clock ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#log = options.log ?? defaultLog;
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#stopped = false;
    this.#timer = setInterval(() => {
      void this.#tick();
    }, this.#intervalMs);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  async #tick(): Promise<void> {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    try {
      const result = await this.runOnce();
      if (result.status === "skipped") {
        this.#log("descent_skipped", { reason: result.reason });
      }
    } catch (error) {
      this.#log("descent_failed", {
        message: error instanceof Error ? error.message : "descent run failed",
      });
    } finally {
      this.#running = false;
    }
  }

  async runOnce(): Promise<DescentRunResult> {
    const contextResponse = await this.#client.context();
    if (contextResponse.notModified) {
      return { status: "skipped", reason: "context_not_modified" };
    }
    const context = contextResponse.data;
    if (context.phase?.name !== "mining") {
      return { status: "skipped", reason: "phase_not_mining" };
    }

    const anchorTick = context.tick - 2;
    if (anchorTick < 0) return { status: "skipped", reason: "anchor_tick_negative" };
    const anchor = await this.#client.anchor({ tick: anchorTick });
    if (anchor.status !== "ok" || anchor.digest === undefined) {
      return { status: "skipped", reason: "anchor_unavailable" };
    }

    const taskData = await this.#client.taskData(anchorTick);
    let task: DescentTask;
    try {
      task = buildDescentTask(context, taskData, anchor);
    } catch {
      return { status: "skipped", reason: "invalid_task" };
    }

    const assignments = await this.#client.assignments();
    if (assignments.notModified) {
      return { status: "skipped", reason: "assignments_not_modified" };
    }
    const candidates = this.#candidateSeeds(assignments.data.seeds ?? []);
    if (candidates.length === 0) return { status: "skipped", reason: "no_mineable_identity" };

    const seed = candidates[this.#cursor % candidates.length] as DescentSeed;
    this.#cursor = (this.#cursor + 1) % candidates.length;

    const publicKey = decodePublicKey(seed.publicKey);
    if (publicKey === null) return { status: "skipped", reason: "invalid_public_key" };

    const nodes: DescentTreeNode[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < 20; page += 1) {
      const tree = await this.#client.tree(
        seed.identity,
        cursor === undefined ? undefined : { cursor },
      );
      if (tree.notModified) break;
      nodes.push(...(tree.data.nodes ?? []));
      const next = tree.data.nextCursor;
      if (next === null || next === undefined) break;
      cursor = next;
    }
    const node = selectParentNode(nodes, task.shiftLimit);
    if (node === null) return { status: "skipped", reason: "no_parent_node" };

    const parentAnn = await this.#client.parentAnn(node.selfTick, node.selfIndex);
    if (parentAnn.status !== "ok") return { status: "skipped", reason: "parent_ann_unavailable" };
    const ann = hexDigest(parentAnn.annHex);
    if (ann === null) return { status: "skipped", reason: "parent_ann_invalid" };

    const parent: DescentParent = {
      tick: node.selfTick,
      index: node.selfIndex,
      score: node.score,
      shift: node.shift,
      ann,
    };

    const shapeStart = this.#clock();
    const shapeInfo = await this.#scorer.annShape({ seed: task.miningSeed }, ann);
    this.#log("descent_stage", { stage: "ann_shape", ms: this.#clock() - shapeStart });
    const shape: DescentShape = shapeAnn(ann, shapeInfo.control, shapeInfo.output);

    const designStart = this.#clock();
    const designs = await proposeDesigns(this.#scorer, task, parent, shape, this.#maxDesigns);
    this.#log("descent_stage", {
      stage: "probe",
      ms: this.#clock() - designStart,
      designs: designs.length,
      coupled: shape.coupled,
      readers: shape.readers,
    });
    if (designs.length === 0) {
      const rootOutcome = await this.#attemptRoot(task, seed, publicKey);
      if (rootOutcome !== null) return rootOutcome;
      return { status: "skipped", reason: "no_design" };
    }

    const gate = await readRecordGate(this.#database, seed.identity, task.epoch);

    for (const design of designs) {
      if (!passesRecordGate(gate, { shift: design.predictedShift, error: design.predictedError })) {
        continue;
      }
      const outcome = await this.#attemptDesign({
        design,
        task,
        parent,
        publicKey,
        gate,
        seed,
      });
      if (outcome !== null) return outcome;
    }
    return { status: "skipped", reason: "no_submittable_design" };
  }

  #candidateSeeds(seeds: readonly DescentSeed[]): DescentSeed[] {
    return seeds
      .filter((seed) => seed.live && seed.shouldMineFor)
      .filter((seed) => this.#identities === null || this.#identities.has(seed.identity))
      .sort((left, right) =>
        left.identity < right.identity ? -1 : left.identity > right.identity ? 1 : 0,
      );
  }

  async #attemptRoot(
    task: DescentTask,
    seed: DescentSeed,
    publicKey: Uint8Array,
  ): Promise<DescentRunResult | null> {
    const root = await this.#client.rootAnn(seed.identity);
    if (root.status !== "ok" || root.annHex === undefined) return null;
    const ann = hexDigest(root.annHex);
    if (ann === null) return null;
    const shapeInfo = await this.#scorer.annShape({ seed: task.miningSeed }, ann);
    const shape = shapeAnn(ann, shapeInfo.control, shapeInfo.output);
    const design = proposeRootDesign(shape);
    if (design === null) return null;
    const parent: DescentParent = {
      tick: 0,
      index: 4_294_967_295,
      score: root.rootRecordScore ?? 0,
      shift: root.rootRecordShift ?? 0,
      ann,
    };
    const salt = randomSalt();
    const steps = design.moves.length <= 2 ? 1 : design.moves.length === 3 ? 2 : 4;
    const craftStart = this.#clock();
    const crafted = await this.#scorer.craft(
      { seed: task.miningSeed },
      {
        publicKey,
        anchorDigest: task.anchorDigest,
        ann,
        shift: parent.shift,
        l: 10,
        k: Math.max(steps, 36),
        spec: craftSpec(design),
        salt,
        want: CRAFT_WANT,
        maxTries: CRAFT_MAX_TRIES,
        threads: CRAFT_THREADS,
      },
    );
    this.#log("descent_stage", {
      stage: "root_craft",
      ms: this.#clock() - craftStart,
      hits: crafted.hits.length,
      tries: crafted.tries.toString(),
      readers: shape.readers,
    });
    for (const hit of crafted.hits) {
      const nonce = walkNonce(10, Math.max(steps, 36), hit.counter, salt);
      const scored = await this.#scorer.score(scoreRequest(task, parent, publicKey, nonce));
      if (scored.status !== "scored") continue;
      if (scored.score === undefined || scored.shift === undefined) continue;
      if (!(scored.shift > 0 || BigInt(scored.score) <= task.threshold)) continue;
      const hash = designHash(design, { tick: 0, index: 4_294_967_295 });
      const inserted = await this.#database
        .insert(descentAttempts)
        .values({
          identity: seed.identity,
          epoch: task.epoch,
          anchorTick: task.anchorTick,
          parentTick: 0,
          parentIndex: 4_294_967_295,
          designKind: design.kind,
          designHash: hash,
          moves: design.moves.map((move) => ({ slot: move.slot, target: move.target })),
          nonce: bytesToHex(nonce),
          claimedScore: scored.score,
          claimedShift: scored.shift,
        })
        .onConflictDoNothing()
        .returning({ id: descentAttempts.id });
      const attempt = inserted[0];
      if (attempt === undefined) continue;
      const verdict = await this.#client.submitSolution({
        epoch: task.epoch,
        identity: seed.identity,
        parentTick: 0,
        parentIndex: 4_294_967_295,
        anchorTick: task.anchorTick,
        claimedScore: scored.score,
        nonce: bytesToHex(nonce),
      });
      await this.#database
        .update(descentAttempts)
        .set({
          providerReference: verdict.dedupId,
          providerStatus: verdict.status,
          providerVerdict: verdict.verdict,
          updatedAt: new Date(this.#clock()),
        })
        .where(eq(descentAttempts.id, attempt.id));
      const receipt = await this.#pollReceipt(verdict.dedupId);
      let recordAdvanced = false;
      if (receipt?.status === "scored" && receipt.onchain) {
        if (receipt.computedScore !== undefined && receipt.computedShift !== undefined) {
          recordAdvanced = await applyOnchainRecord(this.#database, {
            identity: seed.identity,
            epoch: task.epoch,
            shift: receipt.computedShift,
            error: BigInt(receipt.computedScore),
            tick: receipt.onchain.tick,
            index: receipt.onchain.index,
            committedAt: new Date(receipt.onchain.committedSeenAt),
            observedAt: new Date(this.#clock()),
          });
        }
      }
      this.#log("descent_submitted", {
        identity: seed.identity,
        epoch: task.epoch,
        designKind: design.kind,
        designHash: hash,
        claimedScore: scored.score,
        claimedShift: scored.shift,
        providerReference: verdict.dedupId,
        providerStatus: receipt?.status ?? verdict.status,
        onchain: receipt?.onchain !== null && receipt?.onchain !== undefined,
        recordAdvanced,
      });
      return {
        status: "submitted",
        identity: seed.identity,
        epoch: task.epoch,
        designKind: design.kind,
        designHash: hash,
        providerReference: verdict.dedupId,
        providerStatus: receipt?.status ?? verdict.status,
        claimedScore: scored.score,
        claimedShift: scored.shift,
        onchain: receipt?.onchain !== null && receipt?.onchain !== undefined,
        recordAdvanced,
      };
    }
    return null;
  }

  async #attemptDesign(input: {
    design: DescentDesign;
    task: DescentTask;
    parent: DescentParent;
    publicKey: Uint8Array;
    gate: RecordGate;
    seed: DescentSeed;
  }): Promise<DescentRunResult | null> {
    const { design, task, parent, publicKey, gate, seed } = input;
    const salt = randomSalt();
    const craftStart = this.#clock();
    const crafted = await this.#scorer.craft(
      { seed: task.miningSeed },
      {
        publicKey,
        anchorDigest: task.anchorDigest,
        ann: parent.ann,
        shift: parent.shift,
        l: NONCE_L,
        k: NONCE_K,
        spec: craftSpec(design),
        salt,
        want: CRAFT_WANT,
        maxTries: CRAFT_MAX_TRIES,
        threads: CRAFT_THREADS,
      },
    );

    this.#log("descent_stage", {
      stage: "craft",
      ms: this.#clock() - craftStart,
      hits: crafted.hits.length,
      tries: crafted.tries.toString(),
    });
    for (const hit of crafted.hits) {
      const nonce = walkNonce(NONCE_L, NONCE_K, hit.counter, salt);
      const scored = await this.#scorer.score(scoreRequest(task, parent, publicKey, nonce));
      if (scored.status !== "scored") continue;
      if (scored.score === undefined || scored.shift === undefined) continue;
      if (!beatsParent({ score: scored.score, shift: scored.shift }, parent)) continue;
      if (!(scored.shift > 0 || BigInt(scored.score) <= task.threshold)) continue;
      if (!passesRecordGate(gate, { shift: scored.shift, error: scored.score })) continue;

      const hash = designHash(design, { tick: parent.tick, index: parent.index });
      const inserted = await this.#database
        .insert(descentAttempts)
        .values({
          identity: seed.identity,
          epoch: task.epoch,
          anchorTick: task.anchorTick,
          parentTick: parent.tick,
          parentIndex: parent.index,
          designKind: design.kind,
          designHash: hash,
          moves: design.moves.map((move) => ({ slot: move.slot, target: move.target })),
          nonce: bytesToHex(nonce),
          claimedScore: scored.score,
          claimedShift: scored.shift,
        })
        .onConflictDoNothing()
        .returning({ id: descentAttempts.id });
      const attempt = inserted[0];
      if (attempt === undefined) continue;

      const verdict = await this.#client.submitSolution({
        epoch: task.epoch,
        identity: seed.identity,
        parentTick: parent.tick,
        parentIndex: parent.index,
        anchorTick: task.anchorTick,
        claimedScore: scored.score,
        nonce: bytesToHex(nonce),
      });

      await this.#database
        .update(descentAttempts)
        .set({
          providerReference: verdict.dedupId,
          providerStatus: verdict.status,
          providerVerdict: verdict.verdict,
          updatedAt: new Date(this.#clock()),
        })
        .where(eq(descentAttempts.id, attempt.id));

      let providerStatus: string = verdict.status;
      let onchain = false;
      let recordAdvanced = false;
      if (verdict.status === "accepted" || verdict.status === "pending") {
        const receipt = await this.#pollReceipt(verdict.dedupId);
        if (receipt !== null) {
          providerStatus = receipt.status;
          if (receipt.status === "scored" && receipt.onchain) {
            onchain = true;
            if (receipt.computedScore !== undefined && receipt.computedShift !== undefined) {
              recordAdvanced = await applyOnchainRecord(this.#database, {
                identity: seed.identity,
                epoch: task.epoch,
                shift: receipt.computedShift,
                error: BigInt(receipt.computedScore),
                tick: receipt.onchain.tick,
                index: receipt.onchain.index,
                committedAt: new Date(receipt.onchain.committedSeenAt),
                observedAt: new Date(this.#clock()),
              });
            }
          }
          await this.#database
            .update(descentAttempts)
            .set({
              providerStatus: receipt.status,
              ...(receipt.rejectReason === undefined ? {} : { error: receipt.rejectReason }),
              updatedAt: new Date(this.#clock()),
            })
            .where(eq(descentAttempts.id, attempt.id));
        }
      }

      const result: DescentRunResult = {
        status: "submitted",
        identity: seed.identity,
        epoch: task.epoch,
        designKind: design.kind,
        designHash: hash,
        providerReference: verdict.dedupId,
        providerStatus,
        claimedScore: scored.score,
        claimedShift: scored.shift,
        onchain,
        recordAdvanced,
      };
      this.#log("descent_submitted", {
        identity: seed.identity,
        epoch: task.epoch,
        designKind: design.kind,
        designHash: hash,
        claimedScore: scored.score,
        claimedShift: scored.shift,
        providerReference: verdict.dedupId,
        providerStatus,
        onchain,
        recordAdvanced,
      });
      return result;
    }
    return null;
  }

  async #pollReceipt(dedupId: string) {
    for (let attempt = 0; attempt < RECEIPT_POLL_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await this.#sleep(RECEIPT_POLL_DELAY_MS);
      const receipt = await this.#client.getSolution(dedupId);
      if (receipt.onchain) return receipt;
      if (receipt.status === "rejected" || receipt.status === "expired") return receipt;
    }
    return null;
  }
}
