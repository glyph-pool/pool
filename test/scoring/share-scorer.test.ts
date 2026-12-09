import { describe, expect, it } from "vitest";
import { hexToBytes } from "../../src/mining/hash.ts";
import { ROOT_PARENT_INDEX } from "../../src/mining/job.ts";
import type { MiningJob, ShareScoringInput } from "../../src/mining/types.ts";
import { canonicalTaskHash } from "../../src/scoring/canonical.ts";
import type { ScoreRequest } from "../../src/scoring/client.ts";
import { ScorerHttpClient } from "../../src/scoring/client.ts";
import {
  ScorerInputError,
  ScorerNonceInvalidError,
  ScorerProtocolError,
} from "../../src/scoring/errors.ts";
import { HttpShareScorer } from "../../src/scoring/share-scorer.ts";
import { loadFixture } from "../provider/fixtures.ts";
import {
  MemoryArtifactStore,
  makeInput,
  makeJob,
  makeSolution,
  type StoredFixture,
  storeArtifact,
  TARGETS,
} from "./fixtures.ts";
import {
  type MockHandler,
  MockScorer,
  msgpackResponse,
  scoredBody,
  scoredResponse,
  statusResponse,
} from "./mock-scorer.ts";

interface Harness {
  store: MemoryArtifactStore;
  artifact: StoredFixture;
  job: MiningJob;
  scorer: HttpShareScorer;
  mock: MockScorer;
  requests(): ScoreRequest[];
}

async function harness(
  handler?: MockHandler,
  options: { requestId?: () => string; deadlineMs?: number } = {},
): Promise<Harness> {
  let counter = 0;
  const store = new MemoryArtifactStore();
  const artifact = await storeArtifact(store);
  const job = makeJob(artifact);
  const mock = new MockScorer(
    handler ?? ((call) => scoredResponse(call.requests[0] as ScoreRequest)),
  );
  const client = new ScorerHttpClient({
    baseUrl: "http://scorer.internal:4100",
    fetch: mock.fetch,
    sleep: async () => undefined,
    random: () => 0.5,
  });
  const scorer = new HttpShareScorer({
    client,
    artifacts: store,
    requestId:
      options.requestId ??
      (() => {
        counter += 1;
        return `req-${counter}`;
      }),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  });
  return {
    store,
    artifact,
    job,
    scorer,
    mock,
    requests: () => mock.calls.flatMap((call) => call.requests),
  };
}

function input(job: MiningJob, overrides: Partial<ShareScoringInput> = {}): ShareScoringInput {
  return makeInput(job, overrides);
}

describe("HttpShareScorer request mapping", () => {
  it("builds the canonical request from the verified artifact and job", async () => {
    const h = await harness(undefined, { deadlineMs: 12_000, requestId: () => "req-42" });
    const solution = makeSolution(0x11);
    const result = await h.scorer.scoreShare(input(h.job, { solution }));

    const request = h.requests()[0] as ScoreRequest;
    expect(request.schema).toBe(1);
    expect(request.algorithm).toBe("bpp9000");
    expect(request.request_id).toBe("req-42");
    expect(request.deadline_ms).toBe(12_000);
    expect(request.task.task_id).toBe(`glyph-task-v1:${h.artifact.sha256}`);
    expect(request.task.epoch).toBe(243);
    expect(request.task.shift_limit).toBe(6);
    expect(request.task.max_mutations).toBe(255);
    expect(Array.from(request.task.mining_seed)).toEqual(Array.from(hexToBytes("cd".repeat(32))));
    expect(Array.from(request.task.anchor_tick_digest)).toEqual(
      Array.from(new Uint8Array(32).fill(7)),
    );

    expect(request.task.targets).toHaveLength(8_766);
    expect(Array.from(request.task.targets.subarray(0, 4))).toEqual([0, 1, 0, 1]);
    expect(Array.from(request.task.targets.subarray(-6))).toEqual([0, 1, 0, 1, 0, 1]);
    expect(request.task.targets[0]).toBe(TARGETS.charCodeAt(0) - 0x30);

    const expectedHash = canonicalTaskHash({
      task_id: request.task.task_id,
      epoch: 243,
      mining_seed: hexToBytes("cd".repeat(32)),
      anchor_tick_digest: h.job.anchor.digest,
      shift_limit: 6,
      max_mutations: 255,
      targets: request.task.targets,
    });
    expect(Array.from(request.task.task_hash)).toEqual(Array.from(expectedHash));

    expect(request.parent.ann).toHaveLength(34_816);
    expect(request.parent.shift).toBe(2);
    expect(Array.from(request.public_key)).toEqual(Array.from(new Uint8Array(32).fill(9)));
    expect(Array.from(request.nonce)).toEqual(Array.from(solution));

    expect(result).toEqual({ score: 5_690n, shift: 0, parent: { score: 5_884n, shift: 0 } });
  });

  it("passes all 32 nonce bytes, not just the search-index hint", async () => {
    const h = await harness();
    const solution = makeSolution(0x99);
    solution[31] = 0xfe;
    await h.scorer.scoreShare(input(h.job, { solution, nonce: 7n }));
    const request = h.requests()[0] as ScoreRequest;
    expect(request.nonce).toHaveLength(32);
    expect(request.nonce[31]).toBe(0xfe);
    expect(Array.from(request.nonce.subarray(3))).toEqual(Array.from(solution.subarray(3)));
  });

  it("uses the artifact mining seed when the snapshot supplies it", async () => {
    const h = await harness();
    await expect(
      h.scorer.scoreShare(input(h.job, { epochMiningSeed: hexToBytes("cd".repeat(32)) })),
    ).resolves.toMatchObject({ score: 5_690n });
    await expect(
      h.scorer.scoreShare(input(h.job, { epochMiningSeed: new Uint8Array(32) })),
    ).rejects.toBeInstanceOf(ScorerInputError);
  });

  it("rejects a shiftLimit that disagrees with the artifact", async () => {
    const h = await harness();
    await expect(h.scorer.scoreShare(input(h.job, { shiftLimit: 7 }))).rejects.toBeInstanceOf(
      ScorerInputError,
    );
  });
});

describe("HttpShareScorer fail-closed inputs", () => {
  it("rejects a non-canonical nonce before any request", async () => {
    const h = await harness();
    const wrongAlgorithm = makeSolution();
    wrongAlgorithm[0] = 2;
    await expect(
      h.scorer.scoreShare(input(h.job, { solution: wrongAlgorithm })),
    ).rejects.toBeInstanceOf(ScorerNonceInvalidError);

    const wrongMode = makeSolution();
    wrongMode[1] = 0x12;
    await expect(h.scorer.scoreShare(input(h.job, { solution: wrongMode }))).rejects.toBeInstanceOf(
      ScorerNonceInvalidError,
    );

    const tooManyMutations = makeSolution();
    tooManyMutations[2] = 6;
    const limitedJob = makeJob(h.artifact, { nonce: { min: 0n, max: 5n } });
    await expect(
      h.scorer.scoreShare(input(limitedJob, { solution: tooManyMutations })),
    ).rejects.toBeInstanceOf(ScorerNonceInvalidError);

    const shortNonce = makeSolution().subarray(0, 31);
    await expect(
      h.scorer.scoreShare(input(h.job, { solution: shortNonce })),
    ).rejects.toBeInstanceOf(ScorerInputError);
    expect(h.mock.calls).toHaveLength(0);
  });

  it("rejects a parent ANN of the wrong length before any request", async () => {
    const h = await harness();
    const badAnn = makeJob(h.artifact, {}, { ann: new Uint8Array(100) });
    await expect(h.scorer.scoreShare(input(badAnn))).rejects.toBeInstanceOf(ScorerInputError);
    expect(h.mock.calls).toHaveLength(0);
  });

  it("rejects a parent shift above the shift limit", async () => {
    const h = await harness();
    const badShift = makeJob(h.artifact, {}, { shift: 7 });
    await expect(h.scorer.scoreShare(input(badShift))).rejects.toBeInstanceOf(ScorerInputError);
  });

  it("fails closed when the artifact is missing", async () => {
    const h = await harness();
    const empty = new MemoryArtifactStore();
    const client = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      fetch: h.mock.fetch,
    });
    const scorer = new HttpShareScorer({ client, artifacts: empty });
    await expect(scorer.scoreShare(input(h.job))).rejects.toBeInstanceOf(ScorerInputError);
  });

  it("fails closed when artifact bytes do not match their address", async () => {
    const h = await harness();
    const tampered = Uint8Array.from(h.artifact.bytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    h.store.records.set(h.artifact.sha256, tampered);
    await expect(h.scorer.scoreShare(input(h.job))).rejects.toBeInstanceOf(ScorerInputError);
  });

  it("maps scorer validation statuses to typed failures", async () => {
    for (const status of [
      "invalid_task",
      "task_hash_mismatch",
      "invalid_ann",
      "invalid_parent_shift",
    ] as const) {
      const h = await harness((call) => statusResponse(call.requests[0] as ScoreRequest, status));
      await expect(h.scorer.scoreShare(input(h.job))).rejects.toBeInstanceOf(ScorerInputError);
    }

    const nonce = await harness((call) =>
      statusResponse(call.requests[0] as ScoreRequest, "invalid_nonce"),
    );
    await expect(nonce.scorer.scoreShare(input(nonce.job))).rejects.toBeInstanceOf(
      ScorerNonceInvalidError,
    );

    const envelope = await harness((call) =>
      statusResponse(call.requests[0] as ScoreRequest, "invalid_request"),
    );
    await expect(envelope.scorer.scoreShare(input(envelope.job))).rejects.toBeInstanceOf(
      ScorerProtocolError,
    );
  });

  it("fails closed when a depth share has no parent rating", async () => {
    const h = await harness((call) =>
      msgpackResponse(scoredBody(call.requests[0] as ScoreRequest)),
    );
    await expect(h.scorer.scoreShare(input(h.job))).rejects.toBeInstanceOf(ScorerProtocolError);
  });

  it("accepts a root share without a parent rating", async () => {
    const h = await harness((call) =>
      msgpackResponse(scoredBody(call.requests[0] as ScoreRequest)),
    );
    const rootJob = makeJob(
      h.artifact,
      {},
      { tick: 0, index: ROOT_PARENT_INDEX, shift: 0, score: 0xffffffffn },
    );
    await expect(h.scorer.scoreShare(input(rootJob))).resolves.toEqual({
      score: 5_690n,
      shift: 0,
    });
  });
});

describe("HttpShareScorer caching and batching", () => {
  it("loads and verifies an immutable artifact once", async () => {
    const h = await harness();
    await h.scorer.scoreShare(input(h.job, { solution: makeSolution(1) }));
    await h.scorer.scoreShare(input(h.job, { solution: makeSolution(2) }));
    expect(h.store.gets).toBe(1);
    expect(h.mock.calls).toHaveLength(2);
  });

  it("batches only shares with the same descriptor and keeps per-item identity", async () => {
    const h = await harness((call) =>
      msgpackResponse({
        schema: 1,
        results: call.requests.map((entry) =>
          scoredBody(entry, { parentError: 5_884, parentShift: 0 }),
        ),
      }),
    );
    const results = await h.scorer.scoreShares([
      input(h.job, { solution: makeSolution(1) }),
      input(h.job, { solution: makeSolution(2) }),
    ]);
    expect(results).toHaveLength(2);
    expect(h.mock.calls).toHaveLength(1);
    expect(h.mock.calls[0]?.path).toBe("/v1/score-batch");
    const ids = h.requests().map((entry) => entry.request_id);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.length > 0)).toBe(true);
  });

  it("does not batch shares over different task descriptors", async () => {
    const h = await harness((call) => scoredResponse(call.requests[0] as ScoreRequest));
    const otherArtifact = await storeArtifact(h.store, { anchorTick: 93_225_925 });
    const otherJob = makeJob(otherArtifact);
    const results = await h.scorer.scoreShares([
      input(h.job, { solution: makeSolution(1) }),
      input(otherJob, { solution: makeSolution(2) }),
    ]);
    expect(results).toHaveLength(2);
    expect(h.mock.calls).toHaveLength(2);
    expect(h.mock.calls.every((call) => call.path === "/v1/score")).toBe(true);
    expect(h.requests()[0]?.task.task_id).not.toBe(h.requests()[1]?.task.task_id);
  });
});

describe("live provider fixtures", () => {
  it("turns an epoch-243 job and share into the expected scorer request", async () => {
    const context = loadFixture<{
      epoch: number;
      spectrumDigest: string;
      topologyHash: string;
      dataHash: string;
    }>("context");
    const taskData = loadFixture<{
      epoch: number;
      anchorTick: number;
      shiftLimit: number;
      baseHour: number;
      targets: string;
    }>("task-data");
    const anchor = loadFixture<{ tick: number; digest: string }>("anchor");
    const rootAnn = loadFixture<{ annHex: string }>("root-ann");
    const assignments = loadFixture<{ seeds: { publicKey: string }[] }>("assignments");

    const store = new MemoryArtifactStore();
    const artifact = await storeArtifact(store, {
      epoch: context.epoch,
      anchorTick: taskData.anchorTick,
      shiftLimit: taskData.shiftLimit,
      baseHour: taskData.baseHour,
      targets: taskData.targets,
      spectrumDigest: context.spectrumDigest,
      topologyHash: context.topologyHash,
      dataHash: context.dataHash,
    });
    const publicKey = assignments.seeds[0]?.publicKey as string;
    const job = makeJob(
      artifact,
      {
        anchor: { tick: anchor.tick, digest: hexToBytes(anchor.digest) },
        seed: new Uint8Array(Buffer.from(publicKey, "base64")),
        nonce: { min: 0n, max: 255n },
      },
      { tick: 0, index: ROOT_PARENT_INDEX, shift: 0, ann: hexToBytes(rootAnn.annHex) },
    );
    const mock = new MockScorer((call) => scoredResponse(call.requests[0] as ScoreRequest));
    const client = new ScorerHttpClient({
      baseUrl: "http://scorer.internal:4100",
      fetch: mock.fetch,
      sleep: async () => undefined,
    });
    const scorer = new HttpShareScorer({
      client,
      artifacts: store,
      requestId: () => "fixture-req",
    });
    const solution = makeSolution(0x33);
    const result = await scorer.scoreShare(makeInput(job, { solution }));

    const request = mock.calls[0]?.requests[0] as ScoreRequest;
    expect(request.task.epoch).toBe(243);
    expect(request.task.shift_limit).toBe(taskData.shiftLimit);
    expect(Array.from(request.task.mining_seed)).toEqual(
      Array.from(hexToBytes(context.spectrumDigest)),
    );
    expect(Array.from(request.task.anchor_tick_digest)).toEqual(
      Array.from(hexToBytes(anchor.digest)),
    );
    expect(request.task.targets).toHaveLength(taskData.targets.length);
    expect(Array.from(request.task.targets.slice(0, 16))).toEqual(
      Array.from(taskData.targets.slice(0, 16), (character) => character.charCodeAt(0) - 0x30),
    );
    expect(request.parent.ann).toHaveLength(34_816);
    expect(Buffer.from(request.parent.ann).toString("hex")).toBe(rootAnn.annHex);
    expect(Array.from(request.nonce)).toEqual(Array.from(solution));
    expect(result).toEqual({ score: 5_690n, shift: 0, parent: { score: 5_884n, shift: 0 } });
  });
});
