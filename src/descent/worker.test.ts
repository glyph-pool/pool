import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/client.ts";
import { applyOnchainRecord, readRecordGate } from "../jobs/record.ts";
import { shapeAnn } from "./ann.ts";
import { proposeDesigns } from "./design.ts";
import { craftSpec, randomSalt, walkNonce } from "./nonce.ts";
import { buildDescentTask, scoreRequest } from "./task.ts";
import type { DescentDesign, DescentShape, DescentTask, ScoreRequest } from "./types.ts";
import { DescentWorker, designHash } from "./worker.ts";

vi.mock("../jobs/record.ts", () => ({
  readRecordGate: vi.fn(),
  applyOnchainRecord: vi.fn(),
  beatsRecord: (
    candidate: { shift: number; error: bigint },
    record: { shift: number; error: bigint },
  ) => {
    if (candidate.shift !== record.shift) return candidate.shift > record.shift;
    return candidate.error < record.error;
  },
}));

vi.mock("./task.ts", () => ({
  buildDescentTask: vi.fn(),
  scoreRequest: vi.fn(),
}));

vi.mock("./ann.ts", () => ({
  shapeAnn: vi.fn(),
  rank: vi.fn(),
  withMoves: vi.fn(),
}));

vi.mock("./design.ts", () => ({
  proposeDesigns: vi.fn(),
}));

vi.mock("./nonce.ts", () => ({
  craftSpec: vi.fn(),
  randomSalt: vi.fn(),
  walkNonce: vi.fn(),
}));

const EPHEMERAL = { notModified: false, requestId: "r", etag: null, fetchedAt: 0 };
const IDENTITY = "A".repeat(60);
const PUBLIC_KEY = Buffer.alloc(32, 1).toString("base64");
const ANN = new Uint8Array(34);
const ANCHOR_DIGEST = new Uint8Array(32);
const MINING_SEED = new Uint8Array(32);

const task = {
  epoch: 229,
  anchorTick: 100,
  anchorDigest: ANCHOR_DIGEST,
  miningSeed: MINING_SEED,
  targets: new Uint8Array(8_860),
  shiftLimit: 100,
  maxMutations: 3,
  taskId: "task",
  taskHash: new Uint8Array(32),
  threshold: 300n,
} satisfies DescentTask;

const shape = {} as DescentShape;

const design: DescentDesign = {
  kind: "cut",
  moves: [{ slot: 30, target: 20 }],
  predictedError: 30,
  predictedShift: 60,
  note: "cut",
};

interface AttemptRow {
  id: string;
  providerReference?: string;
  providerStatus?: string;
  error?: string;
  [key: string]: unknown;
}

function fakeDatabase(rows: Map<string, AttemptRow>): Db {
  const db = {
    insert: () => ({
      values: (value: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            const key = `${value.identity}|${value.epoch}|${value.designHash}`;
            if (rows.has(key)) return [];
            const id = `attempt-${rows.size + 1}`;
            rows.set(key, { ...value, id } as AttemptRow);
            return [{ id }];
          },
        }),
      }),
    }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: async () => {
          const latest = [...rows.values()].at(-1);
          if (latest) Object.assign(latest, patch);
          return [];
        },
      }),
    }),
  };
  return db as unknown as Db;
}

function fakeClient(overrides: Record<string, unknown> = {}) {
  return {
    context: async () => ({
      ...EPHEMERAL,
      data: {
        mode: "live",
        networkEpoch: 229,
        activatesAtEpoch: 229,
        epoch: 229,
        tick: 102,
        spectrumDigest: "00".repeat(32),
        topologyHash: "00".repeat(32),
        dataHash: "00".repeat(32),
        threshold: 500,
        freshnessWindowTicks: 10,
        solutionCount: 1,
        freeAnnSlots: 1,
        maxChildrenPerParent: 1,
        nonceRules: {
          modeMin: 0,
          modeMax: 0,
          lMask: 3,
          algoByte: 0,
          lMin: 1,
          lMax: 1,
          kMin: 0,
          kMax: 0,
        },
        advanceThreshold: 1_000,
        populationThreshold: 1_000,
        phase: {
          name: "mining",
          epoch: 229,
          missing: null,
          seedsDisagree: false,
          prepare: "done",
        },
      },
    }),
    anchor: async () => ({
      mode: "live",
      epoch: 229,
      status: "ok",
      tick: 100,
      digest: "ab".repeat(32),
    }),
    taskData: async () => ({
      mode: "live",
      epoch: 229,
      tick: 100,
      anchorTick: 100,
      valid: true,
      baseHour: 0,
      shiftLimit: 100,
      targets: "0".repeat(8_860),
    }),
    assignments: async () => ({
      ...EPHEMERAL,
      data: {
        epoch: 229,
        qualifiedIndexed: true,
        miningLimit: 1,
        tenant: "t",
        wallets: null,
        seeds: [
          {
            id: IDENTITY,
            alias: "a",
            tenant: "t",
            identity: IDENTITY,
            publicKey: PUBLIC_KEY,
            shouldMineFor: true,
            live: true,
            node: "n",
            priority: 0,
            qualified: true,
            effectiveBcScore: 0,
          },
        ],
      },
    }),
    tree: async () => ({
      ...EPHEMERAL,
      data: {
        mode: "live",
        identity: IDENTITY,
        epoch: 229,
        tick: 102,
        count: 1,
        nextCursor: null,
        nodes: [
          {
            selfTick: 400,
            selfIndex: 2,
            parentTick: 1,
            parentIndex: 0,
            score: 100,
            shift: 50,
            childCount: 0,
            anchorTick: 100,
            depth: 2,
            nonce: "",
          },
        ],
      },
    }),
    parentAnn: async () => ({
      mode: "live",
      parentTick: 400,
      parentIndex: 2,
      epoch: 229,
      status: "ok",
      annBytes: ANN.byteLength,
      annHex: Buffer.from(ANN).toString("hex"),
    }),
    submitSolution: vi.fn(async () => ({
      mode: "live",
      dedupId: "dedup-1",
      status: "accepted",
      verdict: "accepted",
      verdictCode: 0,
      epoch: 229,
      receivedTick: 102,
      hosted: true,
    })),
    getSolution: vi.fn(async () => ({
      dedupId: "dedup-1",
      epoch: 229,
      identity: IDENTITY,
      source: "ant-bus",
      seed: "00",
      nonce: "00".repeat(32),
      status: "scored",
      stagedAt: new Date(0).toISOString(),
      onchain: { tick: 500, index: 7, depth: 3, committedSeenAt: new Date(1_000).toISOString() },
      computedScore: 40,
      computedShift: 60,
    })),
    ...overrides,
  };
}

function fakeScorer(overrides: Record<string, unknown> = {}) {
  return {
    annShape: vi.fn(async () => ({
      control: 1,
      output: 2,
      core: 10,
      cone: 20,
      readers: 0,
      coupled: true,
      free: 900,
    })),
    probe: vi.fn(async () => []),
    moves: vi.fn(),
    craft: vi.fn(async () => ({ hits: [{ counter: 5n, k: 0 }], tries: 1n })),
    score: vi.fn(async () => ({
      schema: 1,
      requestId: "r",
      taskId: "task",
      status: "scored",
      score: 40,
      shift: 60,
      rankingKey: 0,
    })),
    ...overrides,
  };
}

function makeWorker(options: {
  rows?: Map<string, AttemptRow>;
  client?: ReturnType<typeof fakeClient>;
  scorer?: ReturnType<typeof fakeScorer>;
  gate?: {
    tuple: { shift: number; error: bigint; tick: number; index: number } | null;
    source: string | null;
  };
}) {
  const rows = options.rows ?? new Map<string, AttemptRow>();
  const client = options.client ?? fakeClient();
  const scorer = options.scorer ?? fakeScorer();
  const worker = new DescentWorker({
    client: client as never,
    scorer: scorer as never,
    database: fakeDatabase(rows),
    intervalMs: 10_000,
    identities: [IDENTITY],
    maxDesigns: 3,
    clock: () => 1_000,
    sleep: async () => {},
    log: () => {},
  });
  return { worker, rows, client, scorer };
}

const recordGate = {
  tuple: { shift: 50, error: 100n, tick: 400, index: 2 },
  source: "provider_onchain",
};

beforeEach(() => {
  vi.mocked(readRecordGate).mockResolvedValue(recordGate);
  vi.mocked(applyOnchainRecord).mockResolvedValue(true);
  vi.mocked(buildDescentTask).mockReturnValue(task);
  vi.mocked(scoreRequest).mockReturnValue({} as unknown as ScoreRequest);
  vi.mocked(shapeAnn).mockReturnValue(shape);
  vi.mocked(proposeDesigns).mockResolvedValue([design]);
  vi.mocked(craftSpec).mockReturnValue("seq:1000:0:30:20");
  vi.mocked(randomSalt).mockReturnValue(7n);
  vi.mocked(walkNonce).mockReturnValue(new Uint8Array(32).fill(9));
});

describe("DescentWorker", () => {
  it("skips a design whose predicted rank does not strictly beat the record", async () => {
    const { worker, client, scorer } = makeWorker({});
    vi.mocked(proposeDesigns).mockResolvedValue([
      { ...design, predictedShift: 50, predictedError: 100 },
    ]);

    const result = await worker.runOnce();

    expect(result).toEqual({ status: "skipped", reason: "no_submittable_design" });
    expect(scorer.craft).not.toHaveBeenCalled();
    expect(client.submitSolution).not.toHaveBeenCalled();
    expect(applyOnchainRecord).not.toHaveBeenCalled();
  });

  it("submits a scoring design and advances the record from an on-chain receipt", async () => {
    const { worker, rows, client } = makeWorker({});

    const result = await worker.runOnce();

    expect(result).toMatchObject({
      status: "submitted",
      identity: IDENTITY,
      claimedScore: 40,
      claimedShift: 60,
      providerStatus: "scored",
      onchain: true,
      recordAdvanced: true,
    });
    expect(client.submitSolution).toHaveBeenCalledWith({
      epoch: 229,
      identity: IDENTITY,
      parentTick: 400,
      parentIndex: 2,
      anchorTick: 100,
      claimedScore: 40,
      nonce: "09".repeat(32),
    });
    expect(applyOnchainRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        identity: IDENTITY,
        epoch: 229,
        shift: 60,
        error: 40n,
        tick: 500,
        index: 7,
        committedAt: new Date(1_000),
      }),
    );
    const row = rows.get(`${IDENTITY}|229|${designHash(design, { tick: 400, index: 2 })}`);
    expect(row).toMatchObject({ providerReference: "dedup-1", providerStatus: "scored" });
  });

  it("skips submitting a design whose attempt row already exists", async () => {
    const rows = new Map<string, AttemptRow>([
      [`${IDENTITY}|229|${designHash(design, { tick: 400, index: 2 })}`, { id: "existing" }],
    ]);
    const { worker, client } = makeWorker({ rows });

    const result = await worker.runOnce();

    expect(result).toEqual({ status: "skipped", reason: "no_submittable_design" });
    expect(client.submitSolution).not.toHaveBeenCalled();
    expect(rows.size).toBe(1);
  });
});
