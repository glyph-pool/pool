/**
 * Deterministic end-to-end engine test.
 *
 * One coupled provider root goes through every stage the Qubic engine is meant
 * to own: decouple it, plan from the decoupled network, craft a planned step's
 * seed, score the resulting child through the real `ScorerHttpClient`, and hand
 * the accepted child to the provider as the next job's parent candidate.
 *
 * The provider and the wire scorer are mocked, but no score is fabricated: a
 * single deterministic oracle in this file reads the ANN bytes and the walk
 * seed, and every decoupler/probe/craft/HTTP result is checked against it.
 */
import { describe, expect, it } from "vitest";
import { QubicCraftWorker } from "../../src/engine/craft-worker.ts";
import {
  type CraftHooks,
  type CraftProblem,
  CraftQueue,
  type CraftStore,
  type Seed,
} from "../../src/engine/crafter.ts";
import {
  type EngineJobRequest,
  type EngineJobSelection,
  normalizeEngineSelection,
} from "../../src/engine/job-source.ts";
import type { Design } from "../../src/engine/planner.ts";
import { bytesToHex, hexToBytes } from "../../src/mining/hash.ts";
import { Net, shape } from "../../src/qubic/ann.ts";
import type { CraftHit, CraftQuery, CraftScorer } from "../../src/qubic/crafter.ts";
import { QubicDecoupler, type QubicDecouplerScorer } from "../../src/qubic/decoupler.ts";
import {
  type QubicMove,
  type QubicMoveResult,
  QubicPlanner,
  type QubicPlannerScorer,
  type QubicProbeOptions,
  type QubicProbeRow,
} from "../../src/qubic/planner.ts";
import { rootVariants } from "../../src/qubic/root.ts";
import { type ScoreRequest, ScorerHttpClient } from "../../src/scoring/client.ts";
import { MockScorer, msgpackResponse, scoredBody } from "../scoring/mock-scorer.ts";

const POPULATION = 1024;
const SLOTS = POPULATION * 3;
const CONTROL = 0;
const OUTPUT = 1;
const WALK_STEPS = 1_000;
const SALT = 0n;
const COUNTER_MASK = (1n << 44n) - 1n;

/** A walk seed is an integer seed from the engine or a bigint from the crafter. */
type AnySeed = Seed | bigint;
const IDENTITY = "AAODTQLNBNNVBHNMKJHSFQKYMNIDSITUXJKZBDEBMDTSVYAPPNAUVRKFTOMO";

interface Payload {
  ann: string;
  shift: number;
  err: number;
}

// ---- deterministic network and scoring oracle ---------------------------------

interface Fixture {
  readonly ann: string;
  readonly sources: number[];
  readonly desired: number[];
}

/**
 * A 1024-neuron network with a small control closure and readout cone.
 *
 *   control 0 sources 1 (the output) and 2        -> coupled, one reader
 *   output 1 sources 3, 4, 5 (inside the core)
 *   3, 4, 5 source themselves
 *
 * `desired` is the oracle's target table. Every slot matches except the reader
 * slot 0 and the three cone slots of neuron 1, so one cut and three rewires
 * walk the error down one at a time.
 */
function buildFixture(): Fixture {
  const sources = new Array<number>(SLOTS);
  for (let neuron = 0; neuron < POPULATION; neuron += 1) {
    sources[neuron * 3] = neuron;
    sources[neuron * 3 + 1] = neuron;
    sources[neuron * 3 + 2] = neuron;
  }
  sources[0] = 1;
  sources[1] = 2;
  sources[2] = 2;
  sources[3] = 3;
  sources[4] = 4;
  sources[5] = 5;

  const desired = sources.slice();
  desired[0] = 2;
  desired[3] = 6;
  desired[4] = 7;
  desired[5] = 8;

  const raw = new Uint8Array(POPULATION * 34);
  for (let slot = 0; slot < SLOTS; slot += 1) {
    const value = sources[slot] as number;
    raw[2 * slot] = value & 0xff;
    raw[2 * slot + 1] = value >> 8;
  }
  const startTrits = SLOTS * 2;
  const lutTrits = startTrits + POPULATION;
  for (let neuron = 0; neuron < POPULATION; neuron += 1) {
    raw[startTrits + neuron] = neuron % 3;
    for (let index = 0; index < 27; index += 1) {
      raw[lutTrits + neuron * 27 + index] = (neuron + index * 7) % 3;
    }
  }
  return { ann: bytesToHex(raw), sources, desired };
}

const fixture = buildFixture();

function errorOf(sources: readonly number[], desired: readonly number[]): number {
  let error = 0;
  for (let slot = 0; slot < SLOTS; slot += 1) {
    if (sources[slot] !== desired[slot]) error += 1;
  }
  return error;
}

function annWithSources(parent: string, sources: readonly number[]): string {
  const raw = Net.fromHex(parent, POPULATION).raw.slice();
  for (let slot = 0; slot < SLOTS; slot += 1) {
    const value = sources[slot] as number;
    raw[2 * slot] = value & 0xff;
    raw[2 * slot + 1] = value >> 8;
  }
  return bytesToHex(raw);
}

function decodeSeed(seed: AnySeed): { L: number; K: number; counter: number } {
  const value = BigInt(seed);
  return {
    L: Number((value >> 52n) & 0xfn),
    K: Number((value >> 44n) & 0xffn),
    counter: Number(value & COUNTER_MASK),
  };
}

/** Cell 0 of the walk stream is the seed's counter; later cells are an LCG. */
function changeAt(counter: number, step: number): readonly [number, number] {
  if (step === 0) return [counter % SLOTS, Math.floor(counter / SLOTS) % POPULATION];
  const mixed =
    (Math.imul(counter, 1_664_525) + 1_013_904_223 + Math.imul(step, 2_654_435_761)) >>> 0;
  return [mixed % SLOTS, Math.floor(mixed / SLOTS) % POPULATION];
}

interface WalkOutcome {
  ann: string;
  sources: number[];
  error: number;
  applied: QubicMove[];
}

const oracle = {
  error(ann: string): number {
    return errorOf(Net.fromHex(ann, POPULATION).sources(), fixture.desired);
  },

  shape(ann: string) {
    return shape(Net.fromHex(ann, POPULATION), CONTROL, OUTPUT);
  },

  /**
   * The scorer's walk law for this fixture: up to 1000 single changes; a change
   * is kept when it does not worsen the error, unless it falls inside the
   * seed's K explore steps.
   */
  walk(parent: string, seed: AnySeed): WalkOutcome {
    const sources = Net.fromHex(parent, POPULATION).sources();
    const { K, counter } = decodeSeed(seed);
    let error = errorOf(sources, fixture.desired);
    const applied: QubicMove[] = [];
    for (let step = 0; step < WALK_STEPS; step += 1) {
      const [slot, target] = changeAt(counter, step);
      const previous = sources[slot] as number;
      if (target === previous) continue;
      const wasCorrect = previous === fixture.desired[slot];
      const isCorrect = target === fixture.desired[slot];
      const candidate = error + (wasCorrect ? 1 : 0) - (isCorrect ? 1 : 0);
      if (step < K || candidate <= error) {
        sources[slot] = target;
        error = candidate;
        applied.push([slot, target]);
      }
    }
    return { ann: annWithSources(parent, sources), sources, error, applied };
  },

  probe(
    ann: string,
    slots: "cone" | readonly number[],
    options?: QubicProbeOptions,
  ): QubicProbeRow[] {
    const sources = Net.fromHex(ann, POPULATION).sources();
    const base = errorOf(sources, fixture.desired);
    const expanded =
      slots === "cone"
        ? [...oracle.shape(ann).cone].flatMap((neuron) => [
            neuron * 3,
            neuron * 3 + 1,
            neuron * 3 + 2,
          ])
        : [...slots];
    if (options?.readoutOnly && oracle.shape(ann).coupled) {
      throw new Error("readout-only probe is invalid on a coupled network");
    }
    const rows: QubicProbeRow[] = [];
    for (const slot of expanded) {
      const current = sources[slot] as number;
      const wasCorrect = current === fixture.desired[slot];
      for (let target = 0; target < POPULATION; target += 1) {
        if (target === current) continue;
        const isCorrect = target === fixture.desired[slot];
        rows.push({
          slot,
          target,
          error: base + (wasCorrect ? 1 : 0) - (isCorrect ? 1 : 0),
          shift: 0,
        });
      }
    }
    return rows;
  },

  moves(ann: string, moves: readonly QubicMove[]): QubicMoveResult {
    const sources = Net.fromHex(ann, POPULATION).sources();
    for (const [slot, target] of moves) sources[slot] = target;
    return {
      error: errorOf(sources, fixture.desired),
      shift: 0,
      ann: annWithSources(ann, sources),
    };
  },
};

// ---- scorer adapters -----------------------------------------------------------

const plannerScorer: QubicPlannerScorer<string> = {
  probe(query) {
    const options: QubicProbeOptions = {};
    if (query.readoutOnly !== undefined) options.readoutOnly = query.readoutOnly;
    if (query.threads !== undefined) options.threads = query.threads;
    return oracle.probe(query.ann, query.slots, options);
  },
  moves(query) {
    return oracle.moves(query.ann, query.moves);
  },
};

const decouplerScorer: QubicDecouplerScorer<string> = {
  probe(_task, ann, _shift, slots, options) {
    return oracle.probe(ann, slots, options);
  },
  moves(_task, ann, _shift, moves) {
    return oracle.moves(ann, moves);
  },
};

/** `seq:1000:0:slot:target[,slot:target...]` -> its ordered moves. */
function parseSeqSpec(spec: string): QubicMove[] {
  const parts = spec.split(":");
  if (parts[0] !== "seq") throw new Error(`unsupported craft spec ${spec}`);
  return parts
    .slice(3)
    .join(":")
    .split(",")
    .map((pair) => {
      const [slot, target] = pair.split(":").map(Number);
      if (slot === undefined || target === undefined) throw new Error(`bad move in ${spec}`);
      return [slot, target] as const;
    });
}

const craftQueries: CraftQuery[] = [];

/**
 * A scorer craft seam that only reports a hit after simulating the walk and
 * confirming the design's change was actually applied.
 */
const craftScorer: CraftScorer = {
  async craft(query): Promise<CraftHit[]> {
    craftQueries.push(query);
    const moves = parseSeqSpec(query.spec);
    const first = moves[0];
    if (first === undefined) return [];
    const counter = first[0] + first[1] * SLOTS;
    if (counter >= query.maxTries) return [];
    const seed = (BigInt(query.L) << 52n) | (BigInt(query.K) << 44n) | BigInt(counter);
    const walked = oracle.walk(query.ann, seed);
    let appliedIndex = 0;
    for (const [slot, target] of walked.applied) {
      const wanted = moves[appliedIndex];
      if (wanted !== undefined && wanted[0] === slot && wanted[1] === target) appliedIndex += 1;
    }
    if (appliedIndex !== moves.length) return [];
    return [{ counter, k: 0 }];
  },
};

// ---- craft queue ---------------------------------------------------------------

const nodes = new Map<string, { id: string; identity: string; payload: string; error: number }>();
const enqueued: { id: string; error: number }[] = [];
const craftedSeeds: Seed[] = [];

const problem: CraftProblem<Payload> = {
  decode: (text) => JSON.parse(text) as Payload,
  encode: (payload) => JSON.stringify(payload),
  craftParams: () => ({
    seed: "cd".repeat(32),
    pub: "ab".repeat(32),
    targets: "01".repeat(4_383),
    salt: SALT.toString(),
    shiftLimit: 6,
  }),
  replay: (parent, seed) => {
    const child = oracle.walk(parent.ann, seed);
    return { payload: { ann: child.ann, shift: 0, err: child.error }, error: child.error };
  },
};

const store: CraftStore = {
  node: (id) => nodes.get(id) ?? null,
  addNode: (input) => {
    const node = {
      id: input.id,
      identity: input.identity,
      payload: input.payload,
      error: input.error,
    };
    nodes.set(node.id, node);
    return { id: node.id, error: node.error };
  },
};

const hooks: CraftHooks = {
  maxChildError: (_identity, parent) => parent.error,
  enqueue: (node) => {
    enqueued.push(node);
  },
  nodeId: (_identity, _parent, seed) => {
    craftedSeeds.push(seed);
    return `node-${String(seed)}`;
  },
  event: () => {},
};

const crafts = new CraftQueue<Payload>({
  workers: [new QubicCraftWorker({ id: "scorer", scorer: craftScorer, crafter: { want: 1 } })],
  problem,
  store,
  hooks,
});

// ---- HTTP scorer ---------------------------------------------------------------

function nonceFor(seed: AnySeed): Uint8Array {
  const { L, K, counter } = decodeSeed(seed);
  const nonce = new Uint8Array(32);
  nonce[0] = 1;
  nonce[1] = (2 << 4) | (L & 0x0f);
  nonce[2] = K;
  const view = new DataView(nonce.buffer);
  view.setBigUint64(8, BigInt(counter), true);
  view.setBigUint64(16, SALT, true);
  return nonce;
}

function scoreRequest(parent: Payload, seed: AnySeed, requestId: string): ScoreRequest {
  return {
    schema: 1,
    request_id: requestId,
    algorithm: "bpp9000",
    task: {
      task_id: `glyph-task-v1:${"ab".repeat(32)}`,
      task_hash: new Uint8Array(32).fill(1),
      epoch: 243,
      mining_seed: new Uint8Array(32).fill(0xcd),
      anchor_tick_digest: new Uint8Array(32).fill(7),
      shift_limit: 6,
      max_mutations: 255,
      targets: new Uint8Array(8_766).fill(1),
    },
    parent: { ann: hexToBytes(parent.ann), shift: parent.shift },
    public_key: new Uint8Array(32).fill(9),
    nonce: nonceFor(seed),
    deadline_ms: 5_000,
  };
}

/** The mock scores exactly the walk the engine replayed, never a constant. */
const httpScorer = new MockScorer((call) => {
  const request = call.requests[0];
  if (request === undefined) throw new Error("scorer mock received no request");
  const parentAnn = bytesToHex(request.parent.ann);
  const seed =
    (BigInt(request.nonce[1]! & 0x0f) << 52n) |
    (BigInt(request.nonce[2]!) << 44n) |
    new DataView(
      request.nonce.buffer,
      request.nonce.byteOffset,
      request.nonce.byteLength,
    ).getBigUint64(8, true);
  const walked = oracle.walk(parentAnn, seed);
  return msgpackResponse(
    scoredBody(request, {
      score: walked.error,
      shift: 0,
      parentError: oracle.error(parentAnn),
      parentShift: request.parent.shift,
    }),
  );
});

const scorer = new ScorerHttpClient({
  baseUrl: "http://scorer.test:4100",
  fetch: httpScorer.fetch,
  sleep: async () => {},
  random: () => 0.5,
  maxAttempts: 1,
});

// ---- provider mock -------------------------------------------------------------

class MockProvider {
  readonly submissions: EngineJobSelection[] = [];

  constructor(
    readonly root: Payload,
    readonly request: EngineJobRequest,
  ) {}

  submit(candidate: unknown): { status: "accepted" | "rejected"; candidate?: EngineJobSelection } {
    const normalized = normalizeEngineSelection(candidate, this.request);
    if (normalized === null) return { status: "rejected" };
    this.submissions.push(normalized);
    return { status: "accepted", candidate: normalized };
  }
}

function payloadOf(node: { payload: string }): Payload {
  return JSON.parse(node.payload) as Payload;
}

// ---- the end-to-end flow -------------------------------------------------------

describe("qubic engine end to end", () => {
  it("decouples a provider root, plans, crafts, scores and offers the next parent", async () => {
    const root: Payload = { ann: fixture.ann, shift: 0, err: oracle.error(fixture.ann) };
    const request: EngineJobRequest = {
      epoch: 243,
      identity: IDENTITY,
      userId: "user-e2e",
      rigId: "rig-e2e",
      lane: 0,
      anchorTick: 1_000,
      shiftLimit: 6,
      miningSeed: new Uint8Array(32),
      initialTick: null,
      now: 1_000,
    };
    const provider = new MockProvider(root, request);

    // 1. A coupled provider root, with the reader cut the root search offers.
    const rootShape = oracle.shape(provider.root.ann);
    expect(rootShape.coupled).toBe(true);
    expect(rootShape.readers.length).toBeGreaterThan(0);
    const variants = rootVariants({ coupled: rootShape.coupled, readers: rootShape.readers });
    expect(variants.some((variant) => variant.cut !== undefined)).toBe(true);

    // 2. Decouple: the design's own prediction is the oracle's exact rewire.
    const decoupler = new QubicDecoupler<string>({
      scorer: decouplerScorer,
      shape: (ann) => {
        const parsed = oracle.shape(ann);
        return {
          coupled: parsed.coupled,
          core: parsed.core,
          readers: parsed.readers,
          output: OUTPUT,
        };
      },
      task: "test:epoch",
    });
    expect(decoupler.state(root)).toBe("coupled");
    const designs = await decoupler.designs(root, 4);
    const cut = designs[0];
    expect(cut).toBeDefined();
    const cutMoves = cut!.moves as QubicMove[];
    expect(oracle.moves(root.ann, cutMoves).error).toBe(cut!.predictedError);

    const decoupled = await crafts.craftChild(
      IDENTITY,
      { id: "root", payload: JSON.stringify(root), error: root.err },
      cut!,
      "line-root",
      5,
    );
    expect(decoupled).not.toBeNull();
    const decoupledSeed = craftedSeeds.at(-1)!;
    const decoupledNode = nodes.get(decoupled!.id)!;
    const decoupledPayload = payloadOf(decoupledNode);
    expect(oracle.shape(decoupledPayload.ann).coupled).toBe(false);
    expect(decoupled!.error).toBe(oracle.error(decoupledPayload.ann));
    expect(decoupled!.error).toBeLessThan(root.err);
    expect(oracle.walk(root.ann, decoupledSeed).applied).toContainEqual(cutMoves[0]);

    // The real HTTP client accepts the decoupled child with the same score the
    // engine replayed; nothing here is a hardcoded result.
    const decoupledScore = await scorer.score(scoreRequest(root, decoupledSeed, "req-decouple"));
    expect(decoupledScore.status).toBe("scored");
    expect(decoupledScore.score).toBe(decoupled!.error);
    expect(decoupledScore.parentError).toBe(root.err);
    expect(decoupledScore.score).toBeLessThan(decoupledScore.parentError!);

    const craftCutQuery = craftQueries.at(-1)!;
    expect(craftCutQuery.ann).toBe(root.ann);
    expect(craftCutQuery.spec).toBe(`seq:1000:0:${cutMoves[0]![0]}:${cutMoves[0]![1]}`);

    // 3. Plan from the decoupled network; every predicted error is confirmed
    // by replaying the plan's moves through the same oracle.
    const planner = new QubicPlanner<string>({
      scorer: plannerScorer,
      shape: (ann) => {
        const parsed = oracle.shape(ann);
        return { coupled: parsed.coupled, free: parsed.free };
      },
      task: "test:epoch",
      beam: 2,
      width: 3,
      depth: 3,
      patience: 3,
      clock: () => 0,
    });
    const plan = await planner.plan("decoupled", decoupledPayload, 1_000);
    expect(plan.steps.length).toBeGreaterThan(0);
    let plannedAnn = decoupledPayload.ann;
    for (const [index, step] of plan.steps.entries()) {
      const confirmed = oracle.moves(plannedAnn, step.moves as QubicMove[]);
      expect(plan.predicted[index]).toBe(confirmed.error);
      plannedAnn = confirmed.ann;
    }
    expect(plan.predicted.at(-1)).toBeLessThan(decoupledPayload.err);

    // 4. Craft the first planned step; the seed is real only because the walk
    // was replayed and the design's change was applied.
    const step = plan.steps[0]!;
    const stepMove = step.moves[0] as QubicMove;
    const child = await crafts.craftChild(
      IDENTITY,
      { id: "decoupled", payload: JSON.stringify(decoupledPayload), error: decoupledPayload.err },
      step as Design,
      "line-plan",
      5,
    );
    expect(child).not.toBeNull();
    const childSeed = craftedSeeds.at(-1)!;
    const childPayload = payloadOf(nodes.get(child!.id)!);
    expect(child!.error).toBe(oracle.error(childPayload.ann));
    expect(oracle.walk(decoupledPayload.ann, childSeed).applied).toContainEqual(stepMove);

    const craftPlanQuery = craftQueries.at(-1)!;
    expect(craftPlanQuery.ann).toBe(decoupledPayload.ann);
    expect(craftPlanQuery.spec).toBe(`seq:1000:0:${stepMove[0]}:${stepMove[1]}`);

    // 5. The scorer accepts the crafted child, and its score is the replay's.
    const childScore = await scorer.score(scoreRequest(decoupledPayload, childSeed, "req-plan"));
    expect(childScore.status).toBe("scored");
    expect(childScore.score).toBe(child!.error);
    expect(childScore.parentError).toBe(decoupledPayload.err);
    expect(childScore.score).toBeLessThan(childScore.parentError!);
    expect(enqueued.map((node) => node.id)).toContain(child!.id);

    // 6. The accepted child is the next job's parent candidate, validated by
    // the provider boundary and accepted by the provider mock exactly once.
    const candidate: EngineJobSelection = {
      parent: {
        tick: request.anchorTick,
        index: 0,
        score: BigInt(child!.error),
        shift: 0,
        ann: hexToBytes(childPayload.ann),
        depth: plan.steps.length,
        childCount: 0,
        anchorTick: request.anchorTick - 1,
      },
      walk: { arms: [[1, 0, 1]], salt: SALT },
    };
    const submitted = provider.submit(candidate);
    expect(submitted.status).toBe("accepted");
    expect(provider.submissions).toHaveLength(1);
    const next = provider.submissions[0]!;
    expect(next.parent.score).toBe(BigInt(childScore.score!));
    expect(next.parent.ann).toEqual(hexToBytes(childPayload.ann));
    expect(next.walk?.arms).toEqual([[1, 0, 1]]);

    // Rejected candidates fall back to the provider's own parent.
    expect(
      provider.submit({
        ...candidate,
        parent: { ...candidate.parent, tick: request.anchorTick + 1 },
      }),
    ).toEqual({
      status: "rejected",
    });
    expect(provider.submissions).toHaveLength(1);
  });
});
