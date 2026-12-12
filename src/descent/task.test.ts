import { describe, expect, it } from "vitest";
import { hexToBytes } from "../mining/hash.ts";
import type { AntAnchor, AntContext, AntTaskData } from "../provider/contracts.ts";
import { canonicalTaskHash, type ScorerTaskDescriptor } from "../scoring/canonical.ts";
import { buildDescentTask, scoreRequest } from "./task.ts";
import type { DescentParent } from "./types.ts";

const SPECTRUM = "11".repeat(32);
const TOPOLOGY = "22".repeat(32);
const DATA = "33".repeat(32);
const ANCHOR = "44".repeat(32);

const context: AntContext = {
  mode: "live",
  networkEpoch: 123,
  activatesAtEpoch: 123,
  epoch: 123,
  tick: 1_000,
  spectrumDigest: SPECTRUM,
  topologyHash: TOPOLOGY,
  dataHash: DATA,
  threshold: 4_000,
  freshnessWindowTicks: 100,
  solutionCount: 10,
  freeAnnSlots: 20,
  maxChildrenPerParent: 2,
  nonceRules: {
    modeMin: 0,
    modeMax: 15,
    lMask: 15,
    algoByte: 1,
    lMin: 1,
    lMax: 10,
    kMin: 0,
    kMax: 3,
  },
  advanceThreshold: 3_900,
  populationThreshold: 1_024,
};

const targets = `${"0".repeat(8_760)}10`;
const taskData: AntTaskData = {
  mode: "live",
  epoch: 123,
  tick: 1_000,
  anchorTick: 998,
  valid: true,
  baseHour: 7,
  shiftLimit: 2,
  targets,
};

const anchor: AntAnchor = {
  mode: "live",
  epoch: 123,
  status: "ok",
  tick: 998,
  digest: ANCHOR,
};

describe("buildDescentTask", () => {
  it("builds the canonical task from provider data", () => {
    const task = buildDescentTask(context, taskData, anchor);

    expect(task.epoch).toBe(123);
    expect(task.anchorTick).toBe(998);
    expect(task.shiftLimit).toBe(2);
    expect(task.maxMutations).toBe(3);
    expect(task.threshold).toBe(4_000n);
    expect(task.miningSeed).toEqual(hexToBytes(SPECTRUM));
    expect(task.anchorDigest).toEqual(hexToBytes(ANCHOR));
    expect(task.targets).toHaveLength(8_762);
    expect(task.targets[8_760]).toBe(1);
    expect(task.targets[8_761]).toBe(0);
    expect(task.taskId).toMatch(/^glyph-task-v1:[0-9a-f]{64}$/);

    const descriptor: ScorerTaskDescriptor = {
      task_id: task.taskId,
      epoch: task.epoch,
      mining_seed: task.miningSeed,
      anchor_tick_digest: task.anchorDigest,
      shift_limit: task.shiftLimit,
      max_mutations: task.maxMutations,
      targets: task.targets,
    };
    expect(task.taskHash).toEqual(canonicalTaskHash(descriptor));
    expect(task.taskHash).toHaveLength(32);
    expect(buildDescentTask(context, taskData, anchor).taskId).toBe(task.taskId);
  });

  it("derives the task id from the epoch and anchor task data", () => {
    const first = buildDescentTask(context, taskData, anchor);
    const second = buildDescentTask(
      context,
      { ...taskData, anchorTick: 997, tick: 999 },
      { ...anchor, tick: 997 },
    );
    expect(first.taskId).not.toBe(second.taskId);
  });

  it("rejects a targets string of the wrong length", () => {
    expect(() =>
      buildDescentTask(context, { ...taskData, targets: "0".repeat(8_760) }, anchor),
    ).toThrow(/8760 \+ shiftLimit/);
  });

  it("rejects non-binary targets", () => {
    expect(() =>
      buildDescentTask(context, { ...taskData, targets: `${"0".repeat(8_761)}2` }, anchor),
    ).toThrow(/only 0 and 1/);
  });

  it("rejects an anchor that is not ok", () => {
    expect(() =>
      buildDescentTask(context, taskData, { mode: "live", epoch: 123, status: "not_found" }),
    ).toThrow(/anchor status/);
  });

  it("rejects an anchor tick that does not match the task", () => {
    expect(() => buildDescentTask(context, taskData, { ...anchor, tick: 997 })).toThrow(
      /anchor tick/,
    );
  });

  it("rejects invalid task data", () => {
    expect(() =>
      buildDescentTask(
        context,
        { ...taskData, valid: false, reason: "anchor_before_epoch" },
        anchor,
      ),
    ).toThrow(/not valid/);
  });
});

describe("scoreRequest", () => {
  const parent: DescentParent = {
    tick: 998,
    index: 4,
    score: 4_200,
    shift: 1,
    ann: new Uint8Array(1),
  };

  it("wraps the task in the scorer wire request", () => {
    const task = buildDescentTask(context, taskData, anchor);
    const publicKey = new Uint8Array(32).fill(9);
    const nonce = new Uint8Array(32).fill(7);

    const request = scoreRequest(task, parent, publicKey, nonce);

    expect(request.schema).toBe(1);
    expect(request.algorithm).toBe("bpp9000");
    expect(request.request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(request.task).toEqual({
      task_id: task.taskId,
      task_hash: task.taskHash,
      epoch: 123,
      mining_seed: task.miningSeed,
      anchor_tick_digest: task.anchorDigest,
      shift_limit: 2,
      max_mutations: 3,
      targets: task.targets,
    });
    expect(request.parent).toEqual({ ann: parent.ann, shift: parent.shift });
    expect(request.public_key).toBe(publicKey);
    expect(request.nonce).toBe(nonce);
    expect(request.deadline_ms).toBe(30_000);
  });

  it("issues a fresh request id per call", () => {
    const task = buildDescentTask(context, taskData, anchor);
    const first = scoreRequest(task, parent, new Uint8Array(32), new Uint8Array(32));
    const second = scoreRequest(task, parent, new Uint8Array(32), new Uint8Array(32));
    expect(first.request_id).not.toBe(second.request_id);
  });
});
