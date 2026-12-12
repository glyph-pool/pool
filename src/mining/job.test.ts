import { describe, expect, it } from "vitest";
import { ANN_BYTES, MAX_UINT64 } from "../protocol/constants.ts";
import {
  assertServableJob,
  clearsRatingFloor,
  evaluateShareRating,
  jobPayloadHash,
  miningJobFromPayload,
  miningJobToPayload,
  ROOT_PARENT_INDEX,
  ratingBeatsParent,
  shareCreditWeight,
} from "./job.ts";
import type { MiningJob, MiningWalk } from "./types.ts";

function makeJob(overrides: Partial<MiningJob> = {}): MiningJob {
  const now = 1_000;
  return {
    jobId: "01KC1C98W00000000000000006",
    epoch: 243,
    issuedAt: now,
    deadline: now + 60_000,
    anchor: { tick: 93_225_924, digest: new Uint8Array(32).fill(7) },
    seed: new Uint8Array(32).fill(9),
    parent: {
      tick: 93_225_923,
      index: 4,
      score: 900n,
      shift: 2,
      ann: new Uint8Array(ANN_BYTES).fill(3),
    },
    task: {
      topologyHash: new Uint8Array(32).fill(1),
      dataHash: new Uint8Array(32).fill(2),
      artifactUrl: "https://artifacts.example/gpp/v1/task.bin",
      artifactSha256: new Uint8Array(32).fill(4),
      sizeBytes: 1_024,
    },
    thresholds: { pool: 4_350n, network: 3_504n },
    nonce: { min: 0n, max: 255n },
    algorithm: { id: "bpp9000", version: "1.0.0" },
    ...overrides,
  };
}

describe("bpp9000 rating policy", () => {
  it("clears the frame-0 floor for any advanced shift", () => {
    expect(clearsRatingFloor({ score: 8_000n, shift: 1 }, 4_350n)).toBe(true);
    expect(clearsRatingFloor({ score: 4_350n, shift: 0 }, 4_350n)).toBe(true);
    expect(clearsRatingFloor({ score: 4_351n, shift: 0 }, 4_350n)).toBe(false);
  });

  it("ranks higher shift first, then lower error", () => {
    expect(ratingBeatsParent({ score: 8_000n, shift: 3 }, { score: 10n, shift: 2 })).toBe(true);
    expect(ratingBeatsParent({ score: 10n, shift: 2 }, { score: 10n, shift: 2 })).toBe(false);
    expect(ratingBeatsParent({ score: 11n, shift: 2 }, { score: 10n, shift: 2 })).toBe(false);
  });

  it("accepts a root child above the error threshold when its shift is advanced", () => {
    const result = evaluateShareRating({
      score: 5_000n,
      shift: 2,
      shiftLimit: 6,
      threshold: 4_350n,
      parent: undefined,
      parentIsRoot: true,
      jobParentShift: 0,
    });
    expect(result).toEqual({ ok: true });
  });

  it("rejects a non-root child that does not beat its parent re-rated on the task", () => {
    expect(
      evaluateShareRating({
        score: 100n,
        shift: 2,
        shiftLimit: 6,
        threshold: 4_350n,
        parent: { score: 100n, shift: 2 },
        parentIsRoot: false,
        jobParentShift: 2,
      }),
    ).toEqual({ ok: false, reason: "PARENT_NOT_BEATEN" });
    expect(
      evaluateShareRating({
        score: 100n,
        shift: 1,
        shiftLimit: 6,
        threshold: 4_350n,
        parent: { score: 100n, shift: 2 },
        parentIsRoot: false,
        jobParentShift: 2,
      }),
    ).toEqual({ ok: false, reason: "PARENT_NOT_BEATEN" });
  });

  it("fails closed when the parent-on-task rating is missing", () => {
    expect(
      evaluateShareRating({
        score: 100n,
        shift: 3,
        shiftLimit: 6,
        threshold: 4_350n,
        parent: undefined,
        parentIsRoot: false,
        jobParentShift: 2,
      }),
    ).toEqual({ ok: false, reason: "PARENT_RATING_UNAVAILABLE" });
    // A parent re-rated at a different shift is compared at that shift; the
    // job's starting shift is a replay seed, not an equality contract.
    expect(
      evaluateShareRating({
        score: 100n,
        shift: 3,
        shiftLimit: 6,
        threshold: 4_350n,
        parent: { score: 900n, shift: 1 },
        parentIsRoot: false,
        jobParentShift: 2,
      }),
    ).toEqual({ ok: true });
  });

  it("rejects a shift above the anchor limit and a missing shift", () => {
    expect(
      evaluateShareRating({
        score: 100n,
        shift: 7,
        shiftLimit: 6,
        threshold: 4_350n,
        parent: { score: 900n, shift: 2 },
        parentIsRoot: false,
        jobParentShift: 2,
      }),
    ).toEqual({ ok: false, reason: "SHIFT_ABOVE_LIMIT" });
    expect(
      evaluateShareRating({
        score: 100n,
        shift: undefined,
        shiftLimit: 6,
        threshold: 4_350n,
        parent: undefined,
        parentIsRoot: true,
        jobParentShift: 0,
      }),
    ).toEqual({ ok: false, reason: "SHIFT_UNAVAILABLE" });
  });

  it("weight increases with shift and decreases with error, and is always positive", () => {
    const perfect = shareCreditWeight(0n, 0);
    expect(perfect).toBeGreaterThan(0n);
    expect(shareCreditWeight(0n, 3)).toBeGreaterThan(perfect);
    expect(shareCreditWeight(100n, 0)).toBeLessThan(perfect);
    expect(shareCreditWeight(8_760n, 0)).toBe(1n);
    expect(shareCreditWeight(9_000n, 0)).toBe(1n);
    expect(shareCreditWeight(4_000n, 6)).toBeGreaterThan(shareCreditWeight(4_000n, 5));
  });
});

describe("job payload shift compatibility", () => {
  it("round-trips parent.shift and decodes a legacy payload as shift 0", () => {
    const job = makeJob();
    const payload = miningJobToPayload(job);
    expect(payload.parent.shift).toBe(2);
    expect(miningJobFromPayload(payload).parent.shift).toBe(2);

    const legacy = { ...payload, parent: { ...payload.parent } } as Record<string, unknown> & {
      parent: Record<string, unknown>;
    };
    delete legacy.parent.shift;
    expect(miningJobFromPayload(legacy as never).parent.shift).toBe(0);
  });

  it("rejects a job whose scalar bounds cannot be served", () => {
    expect(() => assertServableJob(makeJob({ jobId: "not-a-ulid" }))).toThrow(/ULID/);
    expect(() => assertServableJob(makeJob({ epoch: -1 }))).toThrow(/epoch/);
    expect(() =>
      assertServableJob(makeJob({ anchor: { tick: -1, digest: new Uint8Array(32) } })),
    ).toThrow(/anchor tick/);
    expect(() => assertServableJob(makeJob({ task: { ...makeJob().task, sizeBytes: 0 } }))).toThrow(
      /artifact size/,
    );
    expect(() =>
      assertServableJob(
        makeJob({ task: { ...makeJob().task, artifactUrl: "http://insecure.example/task" } }),
      ),
    ).toThrow(/HTTPS/);
    expect(() => assertServableJob(makeJob({ nonce: { min: -1n, max: 255n } }))).toThrow(
      /nonce range/,
    );
    expect(() => assertServableJob(makeJob({ nonce: { min: 0n, max: MAX_UINT64 + 1n } }))).toThrow(
      /nonce range/,
    );
    expect(() =>
      assertServableJob(makeJob({ parent: { ...makeJob().parent, index: ROOT_PARENT_INDEX + 1 } })),
    ).toThrow(/parent index/);
    expect(() =>
      assertServableJob(makeJob({ parent: { ...makeJob().parent, score: -1n } })),
    ).toThrow(/parent score/);
  });

  it("requires the root sentinel and a bounded parent shift", () => {
    expect(() => assertServableJob(makeJob())).not.toThrow();
    expect(() =>
      assertServableJob(makeJob({ parent: { ...makeJob().parent, tick: 0, index: 1 } })),
    ).toThrow(/non-root tick-0/);
    expect(() =>
      assertServableJob(
        makeJob({
          parent: {
            tick: 0,
            index: ROOT_PARENT_INDEX,
            score: 4_294_967_295n,
            shift: 1,
            ann: new Uint8Array(ANN_BYTES),
          },
        }),
      ),
    ).toThrow(/root parent shift/);
    expect(() =>
      assertServableJob(makeJob({ parent: { ...makeJob().parent, shift: 169 } })),
    ).toThrow(/parent shift/);
  });
});

describe("job payload walk hints", () => {
  it("round-trips walk params and keeps them out of the durable payload hash", () => {
    const walk: MiningWalk = {
      arms: [
        [10, 36, 50],
        [1, 0, 50],
      ],
      salt: 9_007_199_254_740_993n,
      cut: [1, 2],
      cutSteps: 4,
    };
    const job = makeJob({ walk });
    const payload = miningJobToPayload(job);
    expect(payload.walk).toEqual({
      arms: [
        [10, 36, 50],
        [1, 0, 50],
      ],
      salt: "9007199254740993",
      cut: [1, 2],
      cutSteps: 4,
    });
    expect(miningJobFromPayload(payload).walk).toEqual(walk);
    // A restart rebuilds the job without its sampling hint; that must not look
    // like a conflicting re-issue of the same job id.
    expect(jobPayloadHash(job)).toBe(jobPayloadHash(makeJob()));
    expect(() => assertServableJob(job)).not.toThrow();
  });

  it("rejects walk params a rig cannot sample", () => {
    const rejected: MiningWalk[] = [
      { arms: [], salt: 1n },
      { arms: [[0, 0, 1]], salt: 1n },
      { arms: [[11, 0, 1]], salt: 1n },
      { arms: [[1, 256, 1]], salt: 1n },
      { arms: [[1, 0, 0]], salt: 1n },
      { arms: [[1, 0, 1.5]], salt: 1n },
      { arms: [[1, 0, 1]], salt: -1n },
      { arms: [[1, 0, 1]], salt: MAX_UINT64 + 1n },
      { arms: [[1, 0, 1]], salt: 1n, cut: [1] },
      { arms: [[1, 0, 1]], salt: 1n, cutSteps: 2 },
      { arms: [[1, 0, 1]], salt: 1n, cut: [1, 1], cutSteps: 2 },
      { arms: [[1, 0, 1]], salt: 1n, cut: [3_072], cutSteps: 2 },
      { arms: [[1, 0, 1]], salt: 1n, cut: [1], cutSteps: 0 },
    ];
    for (const [index, walk] of rejected.entries()) {
      expect(() => assertServableJob(makeJob({ walk })), `walk case ${index}`).toThrow(/walk/);
    }
    expect(() =>
      assertServableJob(makeJob({ walk: { arms: [[10, 0, 1]], salt: 0n } })),
    ).not.toThrow();
  });
});
