/**
 * Neuron-aware parent selection for the provider job source.
 *
 * The engine does not invent a second chain: it chooses a parent that already
 * exists in the provider tree, preferring a decoupled network with spare
 * neurons. When the best parent is still coupled, the job carries a root-style
 * cut walk so rigs can produce a decoupled child.
 */

import { type ParentPolicy, parentComparator } from "../jobs/policy.ts";
import type { ProviderJobReader } from "../jobs/provider-source.ts";
import { hexToBytes } from "../mining/hash.ts";
import { ROOT_PARENT_INDEX } from "../mining/job.ts";
import { ANN_BYTES } from "../protocol/constants.ts";
import type { AntTree, AntTreeNode } from "../provider/index.ts";
import { Net, type Shape, shape } from "../qubic/ann.ts";
import { cutStepsFor } from "../qubic/root.ts";
import type { ScorerHttpClient } from "../scoring/client.ts";
import type {
  EngineJobParent,
  EngineJobRequest,
  EngineJobSelection,
  EngineJobSource,
} from "./job-source.ts";

export interface NeuronJobSourceOptions {
  client: ProviderJobReader;
  scorer: Pick<ScorerHttpClient, "annShape">;
  maxTreePages?: number;
  maxCandidates?: number;
  maxChildren?: number;
  cacheMs?: number;
  now?: () => number;
}

interface Candidate {
  node: AntTreeNode;
  rank: number;
}

interface CachedSelection {
  at: number;
  selection: EngineJobSelection | null;
}

const DEFAULT_OPTIONS = {
  maxTreePages: 4,
  maxCandidates: 8,
  maxChildren: 1,
  cacheMs: 10_000,
};

function rank(score: number, shift: number, policy: ParentPolicy = "best"): number {
  return policy === "easy" ? -score - 1_000 * shift : score - 100_000 * shift;
}

function randomSalt(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function decodeAnn(hex: string | undefined): Uint8Array | null {
  if (hex === undefined || hex.length !== ANN_BYTES * 2) return null;
  try {
    return hexToBytes(hex);
  } catch {
    return null;
  }
}

function rootParent(ann: Uint8Array, score: bigint, shift: number): EngineJobParent {
  return {
    tick: 0,
    index: ROOT_PARENT_INDEX,
    score,
    shift,
    ann,
    depth: 0,
    childCount: null,
    anchorTick: null,
  };
}

export class NeuronJobSource implements EngineJobSource {
  readonly #client: ProviderJobReader;
  readonly #scorer: Pick<ScorerHttpClient, "annShape">;
  readonly #maxTreePages: number;
  readonly #maxCandidates: number;
  readonly #maxChildren: number;
  readonly #cacheMs: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CachedSelection>();

  constructor(options: NeuronJobSourceOptions) {
    this.#client = options.client;
    this.#scorer = options.scorer;
    this.#maxTreePages = options.maxTreePages ?? DEFAULT_OPTIONS.maxTreePages;
    this.#maxCandidates = options.maxCandidates ?? DEFAULT_OPTIONS.maxCandidates;
    this.#maxChildren = options.maxChildren ?? DEFAULT_OPTIONS.maxChildren;
    this.#cacheMs = options.cacheMs ?? DEFAULT_OPTIONS.cacheMs;
    this.#now = options.now ?? Date.now;
  }

  async parentFor(request: EngineJobRequest): Promise<EngineJobSelection | null> {
    const key = `${request.epoch}:${request.identity}:${request.anchorTick}`;
    const now = this.#now();
    const cached = this.#cache.get(key);
    if (cached && now - cached.at < this.#cacheMs) return cached.selection;

    const selection = await this.#select(request);
    this.#cache.set(key, { at: now, selection });
    if (this.#cache.size > 512) {
      for (const [candidate, entry] of this.#cache) {
        if (now - entry.at >= this.#cacheMs) this.#cache.delete(candidate);
      }
    }
    return selection;
  }

  async #select(request: EngineJobRequest): Promise<EngineJobSelection | null> {
    const candidates = await this.#candidates(request);
    if (candidates.length === 0) {
      return this.#root(request);
    }

    let best: {
      parent: EngineJobParent;
      shape: Shape;
      decoupled: boolean;
      free: number;
      rank: number;
      headroom: boolean;
    } | null = null;

    for (const candidate of candidates.slice(0, this.#maxCandidates)) {
      const parent = await this.#parentForNode(candidate.node);
      if (parent === null) continue;
      let structure: Shape;
      try {
        const info = await this.#scorer.annShape(
          { seed: request.miningSeed, deadlineMs: 5_000 },
          parent.ann,
        );
        structure = shape(new Net(parent.ann, 1024), info.control, info.output);
      } catch {
        continue;
      }
      const decoupled = !structure.coupled;
      const entry = {
        parent,
        shape: structure,
        decoupled,
        free: structure.free,
        rank: candidate.rank,
        headroom: candidate.node.shift < request.shiftLimit,
      };
      if (best === null) {
        best = entry;
        continue;
      }
      if (entry.headroom !== best.headroom) {
        if (entry.headroom) best = entry;
        continue;
      }
      if (decoupled !== best.decoupled) {
        if (decoupled) best = entry;
        continue;
      }
      if (decoupled && entry.free > best.free) {
        best = entry;
        continue;
      }
      if (entry.rank < best.rank) best = entry;
    }

    if (best === null) return this.#root(request);
    const walk = best.decoupled ? undefined : this.#cutWalk(best.shape, request);
    return { parent: best.parent, ...(walk === undefined ? {} : { walk }) };
  }

  async #root(request: EngineJobRequest): Promise<EngineJobSelection | null> {
    let root: Awaited<ReturnType<ProviderJobReader["rootAnn"]>>;
    try {
      root = await this.#client.rootAnn(request.identity);
    } catch {
      return null;
    }
    if (root.status !== "ok") return null;
    const ann = decodeAnn(root.annHex);
    if (ann === null) return null;
    let structure: Shape;
    try {
      const info = await this.#scorer.annShape(
        { seed: request.miningSeed, deadlineMs: 5_000 },
        ann,
      );
      structure = shape(new Net(ann, 1024), info.control, info.output);
    } catch {
      return null;
    }
    const parent = rootParent(ann, BigInt(root.rootRecordScore), root.rootRecordShift);
    const walk = structure.coupled ? this.#cutWalk(structure, request) : undefined;
    return { parent, ...(walk === undefined ? {} : { walk }) };
  }

  #cutWalk(structure: Shape, request: EngineJobRequest) {
    if (!structure.coupled || structure.readers.length === 0) return undefined;
    const slots = structure.readers.slice(0, 3);
    const cutSteps = cutStepsFor(slots.length);
    void request;
    return {
      arms: [[10, Math.max(cutSteps, 36), 1] as [number, number, number]],
      salt: randomSalt(),
      cut: slots,
      cutSteps,
    };
  }

  async #parentForNode(node: AntTreeNode): Promise<EngineJobParent | null> {
    let ann: Awaited<ReturnType<ProviderJobReader["parentAnn"]>>;
    try {
      ann = await this.#client.parentAnn(node.selfTick, node.selfIndex);
    } catch {
      return null;
    }
    if (ann.status !== "ok") return null;
    const bytes = decodeAnn(ann.annHex);
    if (bytes === null) return null;
    return {
      tick: node.selfTick,
      index: node.selfIndex,
      score: BigInt(node.score),
      shift: node.shift,
      ann: bytes,
      depth: node.depth,
      childCount: node.childCount,
      anchorTick: node.anchorTick,
    };
  }

  async #candidates(request: EngineJobRequest): Promise<Candidate[]> {
    const nodes: AntTreeNode[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < this.#maxTreePages; page += 1) {
      let response: Awaited<ReturnType<ProviderJobReader["tree"]>>;
      try {
        response = await this.#client.tree(
          request.identity,
          cursor === undefined ? undefined : { cursor },
        );
      } catch {
        break;
      }
      if (response.notModified) break;
      const tree: AntTree = response.data;
      nodes.push(...(tree.nodes ?? []));
      if (tree.nextCursor === null) break;
      cursor = tree.nextCursor;
    }
    return nodes
      .filter(
        (node) =>
          node.shift <= request.shiftLimit &&
          (request.parentPolicy !== "easy" ||
            request.threshold === undefined ||
            BigInt(node.score) <= request.threshold) &&
          node.anchorTick <= request.anchorTick &&
          node.selfTick <= request.anchorTick &&
          (node.childCount ?? 0) < this.#maxChildren,
      )
      .map((node) => ({
        node,
        rank: rank(node.score, node.shift, request.parentPolicy),
      }))
      .sort((left, right) =>
        parentComparator(request.parentPolicy ?? "best")(left.node, right.node),
      );
  }
}
