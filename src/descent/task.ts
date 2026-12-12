import { hexToBytes, sha256Hex } from "../mining/hash.ts";
import type { AntAnchor, AntContext, AntTaskData } from "../provider/contracts.ts";
import { canonicalTaskHash, type ScorerTaskDescriptor } from "../scoring/canonical.ts";
import { BPP9000_ALGORITHM, SCORER_SCHEMA } from "../scoring/client.ts";
import type { DescentParent, DescentTask, ScoreRequest } from "./types.ts";

/** The provider's fixed target window before the shift limit. */
export const TASK_TARGET_HOURS = 8_760;
/** Scorer `/v1/score` wall clock allowance for one replay. */
export const SCORE_DEADLINE_MS = 30_000;

const HEX64 = /^[0-9a-f]{64}$/i;

function fail(message: string): never {
  throw new Error(`descent task: ${message}`);
}

function parseTargets(targets: string, shiftLimit: number): Uint8Array {
  const expected = TASK_TARGET_HOURS + shiftLimit;
  if (targets.length !== expected) {
    fail(`targets must have 8760 + shiftLimit (${expected}) characters, got ${targets.length}`);
  }
  if (!/^[01]*$/.test(targets)) fail("targets must contain only 0 and 1");
  const trits = new Uint8Array(targets.length);
  for (let index = 0; index < targets.length; index += 1) {
    trits[index] = targets.charCodeAt(index) - 0x30;
  }
  return trits;
}

function requireHash(value: string | undefined, name: string): Uint8Array {
  if (value === undefined || !HEX64.test(value)) fail(`${name} must be a 32-byte hexadecimal hash`);
  return hexToBytes(value);
}

/**
 * Build the scoring task for one anchor from live provider data. The task id is
 * a deterministic content hash of the provider task fields, so replaying the
 * same anchor yields the same descriptor.
 */
export function buildDescentTask(
  context: AntContext,
  taskData: AntTaskData,
  anchor: AntAnchor,
): DescentTask {
  if (anchor.status !== "ok") fail(`anchor status is ${anchor.status}, want ok`);
  if (anchor.tick === undefined) fail("anchor tick is missing");
  const anchorDigest = requireHash(anchor.digest, "anchor digest");

  if (!taskData.valid)
    fail(`task data is not valid${taskData.reason === undefined ? "" : ` (${taskData.reason})`}`);
  if (taskData.epoch !== context.epoch) fail("task data epoch does not match the context epoch");
  if (taskData.anchorTick !== anchor.tick) fail("task data anchor tick does not match the anchor");
  if (taskData.shiftLimit === undefined) fail("task data shift limit is missing");
  if (taskData.baseHour === undefined) fail("task data base hour is missing");
  if (taskData.targets === undefined) fail("task data targets are missing");

  const shiftLimit = taskData.shiftLimit;
  if (!Number.isInteger(shiftLimit) || shiftLimit < 0 || shiftLimit > 168) {
    fail("task data shift limit must be an integer in 0..168");
  }
  const targets = parseTargets(taskData.targets, shiftLimit);
  const miningSeed = requireHash(context.spectrumDigest, "spectrum digest");

  const maxMutations = context.nonceRules.kMax;
  if (!Number.isInteger(maxMutations) || maxMutations < 0 || maxMutations > 255) {
    fail("context nonceRules.kMax must be an integer in 0..255");
  }
  if (!Number.isSafeInteger(context.threshold) || context.threshold < 0) {
    fail("context threshold must be a non-negative safe integer");
  }

  const taskId = `glyph-task-v1:${sha256Hex(
    new TextEncoder().encode(
      [
        taskData.epoch,
        taskData.anchorTick,
        shiftLimit,
        taskData.baseHour,
        taskData.targets,
        context.spectrumDigest,
        context.topologyHash,
        context.dataHash,
      ].join("|"),
    ),
  )}`;
  const descriptor: ScorerTaskDescriptor = {
    task_id: taskId,
    epoch: taskData.epoch,
    mining_seed: miningSeed,
    anchor_tick_digest: anchorDigest,
    shift_limit: shiftLimit,
    max_mutations: maxMutations,
    targets,
  };

  return {
    epoch: taskData.epoch,
    anchorTick: taskData.anchorTick,
    anchorDigest,
    miningSeed,
    targets,
    shiftLimit,
    maxMutations,
    taskId,
    taskHash: canonicalTaskHash(descriptor),
    threshold: BigInt(context.threshold),
  };
}

/** The `/v1/score` request that replays one nonce against the parent network. */
export function scoreRequest(
  task: DescentTask,
  parent: DescentParent,
  publicKey: Uint8Array,
  nonce: Uint8Array,
): ScoreRequest {
  return {
    schema: SCORER_SCHEMA,
    request_id: crypto.randomUUID(),
    algorithm: BPP9000_ALGORITHM,
    task: {
      task_id: task.taskId,
      task_hash: task.taskHash,
      epoch: task.epoch,
      mining_seed: task.miningSeed,
      anchor_tick_digest: task.anchorDigest,
      shift_limit: task.shiftLimit,
      max_mutations: task.maxMutations,
      targets: task.targets,
    },
    parent: { ann: parent.ann, shift: parent.shift },
    public_key: publicKey,
    nonce,
    deadline_ms: SCORE_DEADLINE_MS,
  };
}
