import { describe, expect, it } from "vitest";
import {
  decodeGlyphTaskBundle,
  encodeGlyphTaskBundle,
  GLYPH_TASK_VERSION,
  storeGlyphTaskArtifact,
  TaskBundleInvalidError,
  taskArtifactUrl,
  verifyGlyphTaskArtifact,
} from "../../src/jobs/task-artifact.ts";
import type { TaskArtifactStore } from "../../src/mining/artifacts.ts";
import { sha256Hex } from "../../src/mining/hash.ts";

const TARGETS = "01".repeat(4_380);

function input() {
  return {
    epoch: 243,
    anchorTick: 93_225_924,
    shiftLimit: 6,
    baseHour: 40_823,
    targets: `${TARGETS}010101`,
    spectrumDigest: "cd".repeat(32),
    topologyHash: "1d".repeat(32),
    dataHash: "38".repeat(32),
  };
}

class MemoryStore implements TaskArtifactStore {
  readonly records = new Map<string, Uint8Array>();

  async put(content: Uint8Array): Promise<{ sha256: string; sizeBytes: number }> {
    const sha256 = sha256Hex(content);
    this.records.set(sha256, content);
    return { sha256, sizeBytes: content.byteLength };
  }

  async get(
    sha256: string,
  ): Promise<{ sha256: string; sizeBytes: number; content: Uint8Array } | null> {
    const content = this.records.get(sha256);
    return content ? { sha256, sizeBytes: content.byteLength, content } : null;
  }
}

describe("glyph-task-v1 artifact", () => {
  it("encodes deterministic canonical bytes with the full provider task", () => {
    const first = encodeGlyphTaskBundle(input());
    const second = encodeGlyphTaskBundle(input());
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);

    const bundle = decodeGlyphTaskBundle(first);
    expect(bundle.version).toBe(GLYPH_TASK_VERSION);
    expect(bundle.epoch).toBe(243);
    expect(bundle.anchorTick).toBe(93_225_924);
    expect(bundle.shiftLimit).toBe(6);
    expect(bundle.baseHour).toBe(40_823);
    expect(bundle.targets).toBe(input().targets);
    expect(bundle.spectrumDigest).toBe("cd".repeat(32));
    expect(bundle.topologyHash).toBe("1d".repeat(32));
    expect(bundle.dataHash).toBe("38".repeat(32));
  });

  it("verifies SHA-256 and size and rejects tampered bytes", () => {
    const bytes = encodeGlyphTaskBundle(input());
    const stored = { sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength };
    expect(verifyGlyphTaskArtifact(bytes, stored).epoch).toBe(243);

    const tampered = Uint8Array.from(bytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => verifyGlyphTaskArtifact(tampered, stored)).toThrow(TaskBundleInvalidError);
    expect(() =>
      verifyGlyphTaskArtifact(bytes, { ...stored, sizeBytes: stored.sizeBytes + 1 }),
    ).toThrow(TaskBundleInvalidError);
  });

  it("rejects malformed targets and provider hashes", () => {
    expect(() => encodeGlyphTaskBundle({ ...input(), targets: `${TARGETS}01` })).toThrow(
      TaskBundleInvalidError,
    );
    expect(() => encodeGlyphTaskBundle({ ...input(), targets: "2".repeat(8_766) })).toThrow(
      TaskBundleInvalidError,
    );
    expect(() => encodeGlyphTaskBundle({ ...input(), spectrumDigest: "zz" })).toThrow(
      TaskBundleInvalidError,
    );
  });

  it("stores bytes content-addressed and derives the URL only from the public base", async () => {
    const store = new MemoryStore();
    const artifact = await storeGlyphTaskArtifact(store, "https://api.pool.example", input());
    expect(artifact.url).toBe(`https://api.pool.example/v1/tasks/${artifact.sha256}`);
    expect(artifact.sizeBytes).toBeGreaterThan(8_766);
    const stored = await store.get(artifact.sha256);
    expect(stored?.sizeBytes).toBe(artifact.sizeBytes);
    expect(sha256Hex(stored?.content ?? new Uint8Array())).toBe(artifact.sha256);
  });

  it("rejects a non-http public API base", () => {
    expect(() => taskArtifactUrl("ftp://pool.example", "a".repeat(64))).toThrow(
      TaskBundleInvalidError,
    );
    expect(() => taskArtifactUrl("https://pool.example?x=1", "a".repeat(64))).toThrow(
      TaskBundleInvalidError,
    );
  });
});
