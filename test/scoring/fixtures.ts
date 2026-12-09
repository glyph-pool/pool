import { encodeGlyphTaskBundle, type GlyphTaskBundleInput } from "../../src/jobs/task-artifact.ts";
import type { TaskArtifactStore } from "../../src/mining/artifacts.ts";
import { hexToBytes, sha256Hex } from "../../src/mining/hash.ts";
import type { MiningJob, ShareScoringInput } from "../../src/mining/types.ts";
import { ANN_BYTES } from "../../src/protocol/constants.ts";

export const TARGETS = `${"01".repeat(4_380)}010101`;

export function artifactInput(overrides: Partial<GlyphTaskBundleInput> = {}): GlyphTaskBundleInput {
  return {
    epoch: 243,
    anchorTick: 93_225_924,
    shiftLimit: 6,
    baseHour: 40_823,
    targets: TARGETS,
    spectrumDigest: "cd".repeat(32),
    topologyHash: "1d".repeat(32),
    dataHash: "38".repeat(32),
    ...overrides,
  };
}

export class MemoryArtifactStore implements TaskArtifactStore {
  readonly records = new Map<string, Uint8Array>();
  gets = 0;

  async put(content: Uint8Array): Promise<{ sha256: string; sizeBytes: number }> {
    const sha256 = sha256Hex(content);
    this.records.set(sha256, content);
    return { sha256, sizeBytes: content.byteLength };
  }

  async get(
    sha256: string,
  ): Promise<{ sha256: string; sizeBytes: number; content: Uint8Array } | null> {
    this.gets += 1;
    const content = this.records.get(sha256);
    return content ? { sha256, sizeBytes: content.byteLength, content } : null;
  }
}

export interface StoredFixture {
  bytes: Uint8Array;
  sha256: string;
  sizeBytes: number;
  input: GlyphTaskBundleInput;
}

export async function storeArtifact(
  store: MemoryArtifactStore,
  overrides: Partial<GlyphTaskBundleInput> = {},
): Promise<StoredFixture> {
  const input = artifactInput(overrides);
  const bytes = encodeGlyphTaskBundle(input);
  const stored = await store.put(bytes);
  return { bytes, sha256: stored.sha256, sizeBytes: stored.sizeBytes, input };
}

export function makeJob(
  artifact: StoredFixture,
  overrides: Partial<MiningJob> = {},
  parentOverrides: Partial<MiningJob["parent"]> = {},
): MiningJob {
  return {
    jobId: "01KC1C98W00000000000000006",
    epoch: artifact.input.epoch,
    issuedAt: 1_000,
    deadline: 61_000,
    anchor: { tick: artifact.input.anchorTick, digest: new Uint8Array(32).fill(7) },
    seed: new Uint8Array(32).fill(9),
    parent: {
      tick: artifact.input.anchorTick - 1,
      index: 4,
      score: 900n,
      shift: 2,
      ann: new Uint8Array(ANN_BYTES),
      ...parentOverrides,
    },
    task: {
      topologyHash: hexToBytes(artifact.input.topologyHash),
      dataHash: hexToBytes(artifact.input.dataHash),
      artifactUrl: `https://pool.example/v1/tasks/${artifact.sha256}`,
      artifactSha256: hexToBytes(artifact.sha256),
      sizeBytes: artifact.sizeBytes,
    },
    thresholds: { pool: 4_350n, network: 3_504n },
    nonce: { min: 0n, max: 255n },
    algorithm: { id: "bpp9000", version: "1.0.0" },
    ...overrides,
  };
}

/** Canonical nonce: algorithm 1, L=2 wiring mode, K=5, distinct tail bytes. */
export function makeSolution(tag = 0xa5): Uint8Array {
  const nonce = new Uint8Array(32);
  nonce[0] = 1;
  nonce[1] = 0x22;
  nonce[2] = 5;
  for (let index = 3; index < 32; index += 1) {
    nonce[index] = (index * 17 + tag) & 0xff;
  }
  return nonce;
}

export function makeInput(
  job: MiningJob,
  overrides: Partial<ShareScoringInput> = {},
): ShareScoringInput {
  return {
    job,
    nonce: 42n,
    solution: makeSolution(),
    ...overrides,
  };
}
