import { describe, expect, it } from "vitest";
import {
  canonicalTaskHash,
  encodeScorerTaskDescriptor,
  type ScorerTaskDescriptor,
  validateScorerTaskDescriptor,
} from "../../src/scoring/canonical.ts";
import { TARGETS } from "./fixtures.ts";

// Produced by the pinned C++ scorer:
// `glyph-scorer task-hash --request <canonical map>` for the same descriptor.
const EXPECTED_HASH = "208fd28eb0f56201e61895a2474ff21abed8ad2c2d0591cb770c77d0eb11ee11";

function descriptor(overrides: Partial<ScorerTaskDescriptor> = {}): ScorerTaskDescriptor {
  return {
    task_id: "fixture-task",
    epoch: 243,
    mining_seed: new Uint8Array(32).fill(0xcd),
    anchor_tick_digest: new Uint8Array(32).fill(0x07),
    shift_limit: 6,
    max_mutations: 255,
    targets: Uint8Array.from(TARGETS, (character) => character.charCodeAt(0) - 0x30),
    ...overrides,
  };
}

describe("canonical scorer task descriptor", () => {
  it("matches the pinned scorer's canonical task hash", () => {
    expect(Buffer.from(canonicalTaskHash(descriptor())).toString("hex")).toBe(EXPECTED_HASH);
  });

  it("encodes map keys in encoded-byte order, not plain string order", () => {
    const bytes = encodeScorerTaskDescriptor(descriptor());
    // Seven entries in a fixmap, first key is the 5-byte "epoch" (0xa5),
    // not "anchor_tick_digest" (0xb2) which sorts first as a plain string.
    expect(bytes[0]).toBe(0x87);
    expect(bytes[1]).toBe(0xa5);
    expect(Buffer.from(bytes.subarray(2, 7)).toString("utf8")).toBe("epoch");
  });

  it("changes the hash when any hashed field changes", () => {
    const base = Buffer.from(canonicalTaskHash(descriptor())).toString("hex");
    const changed = Buffer.from(canonicalTaskHash(descriptor({ max_mutations: 254 }))).toString(
      "hex",
    );
    expect(changed).not.toBe(base);
  });

  it("rejects descriptors the scorer would reject", () => {
    expect(() => validateScorerTaskDescriptor(descriptor({ shift_limit: 7 }))).toThrow(RangeError);
    expect(() => validateScorerTaskDescriptor(descriptor({ max_mutations: 256 }))).toThrow(
      RangeError,
    );
    expect(() =>
      validateScorerTaskDescriptor(descriptor({ mining_seed: new Uint8Array(31) })),
    ).toThrow(RangeError);
    expect(() => validateScorerTaskDescriptor(descriptor({ task_id: "" }))).toThrow(RangeError);
  });
});
