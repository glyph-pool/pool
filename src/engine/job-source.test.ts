import { describe, expect, it } from "vitest";
import { ROOT_PARENT_INDEX } from "../mining/job.ts";
import { ANN_BYTES } from "../protocol/constants.ts";
import { type EngineJobRequest, normalizeEngineSelection } from "./job-source.ts";

const ANN = new Uint8Array(ANN_BYTES).fill(7);

function request(overrides: Partial<EngineJobRequest> = {}): EngineJobRequest {
  return {
    epoch: 243,
    identity: "A".repeat(60),
    userId: "user",
    rigId: "rig",
    lane: 0,
    anchorTick: 1_000,
    shiftLimit: 6,
    miningSeed: new Uint8Array(32),
    initialTick: 900,
    now: 1_000_000,
    ...overrides,
  };
}

function parent(overrides: Record<string, unknown> = {}) {
  return { tick: 950, index: 3, score: 120n, shift: 4, ann: ANN, ...overrides };
}

describe("engine job selection", () => {
  it("accepts a parent and walk inside the provider limits", () => {
    const selection = normalizeEngineSelection(
      {
        parent: parent({ depth: 3, childCount: 0, anchorTick: 940 }),
        walk: {
          arms: [
            [10, 36, 50],
            [1, 0, 50],
          ],
          salt: 9_007_199_254_740_993n,
          cut: [1, 2],
          cutSteps: 4,
        },
      },
      request(),
    );
    expect(selection).not.toBeNull();
    expect(selection?.parent).toMatchObject({
      tick: 950,
      index: 3,
      score: 120n,
      shift: 4,
      depth: 3,
      childCount: 0,
      anchorTick: 940,
    });
    expect(selection?.parent.ann).toBe(ANN);
    expect(selection?.walk).toEqual({
      arms: [
        [10, 36, 50],
        [1, 0, 50],
      ],
      salt: 9_007_199_254_740_993n,
      cut: [1, 2],
      cutSteps: 4,
    });
  });

  it("defaults unknown lineage metadata to null", () => {
    const selection = normalizeEngineSelection({ parent: parent() }, request());
    expect(selection?.parent).toMatchObject({ depth: null, childCount: null, anchorTick: null });
    expect(selection?.walk).toBeUndefined();
  });

  it("accepts the virtual root only with shift 0", () => {
    const root = { tick: 0, index: ROOT_PARENT_INDEX, score: 4_294_967_295n, shift: 0, ann: ANN };
    expect(normalizeEngineSelection({ parent: root }, request())?.parent).toMatchObject({
      tick: 0,
      index: ROOT_PARENT_INDEX,
      shift: 0,
    });
    expect(normalizeEngineSelection({ parent: { ...root, shift: 1 } }, request())).toBeNull();
    expect(
      normalizeEngineSelection({ parent: { ...root, index: ROOT_PARENT_INDEX - 1 } }, request()),
    ).toBeNull();
  });

  it("rejects parents the provider cannot issue", () => {
    expect(normalizeEngineSelection({ parent: parent({ tick: 1_001 }) }, request())).toBeNull();
    expect(normalizeEngineSelection({ parent: parent({ tick: 899 }) }, request())).toBeNull();
    expect(normalizeEngineSelection({ parent: parent({ shift: 7 }) }, request())).toBeNull();
    expect(
      normalizeEngineSelection({ parent: parent({ index: ROOT_PARENT_INDEX }) }, request()),
    ).toBeNull();
    expect(
      normalizeEngineSelection(
        { parent: parent({ ann: new Uint8Array(ANN_BYTES - 1) }) },
        request(),
      ),
    ).toBeNull();
    expect(normalizeEngineSelection({ parent: parent({ score: -1n }) }, request())).toBeNull();
    expect(normalizeEngineSelection({ parent: parent({ anchorTick: 951 }) }, request())).toBeNull();
    expect(normalizeEngineSelection({ parent: null }, request())).toBeNull();
    expect(normalizeEngineSelection({}, request())).toBeNull();
    expect(normalizeEngineSelection(null, request())).toBeNull();
  });

  it("keeps a valid parent but drops an unusable walk", () => {
    const cases: unknown[] = [
      { arms: [], salt: 1n },
      { arms: [[0, 0, 1]], salt: 1n },
      { arms: [[10, 0, 0]], salt: 1n },
      { arms: [[10, 0, 1.5]], salt: 1n },
      { arms: [[10, 0, 1]], salt: -1n },
      { arms: [[10, 0, 1]], salt: 18_446_744_073_709_551_616n },
      { arms: [[10, 0, 1]], salt: 1n, cut: [1] },
      { arms: [[10, 0, 1]], salt: 1n, cutSteps: 2 },
      { arms: [[10, 0, 1]], salt: 1n, cut: [1, 1], cutSteps: 2 },
      { arms: [[10, 0, 1]], salt: 1n, cut: [3_072], cutSteps: 2 },
      { arms: [[10, 0, 1]], salt: 1n, cut: [1], cutSteps: 0 },
    ];
    for (const walk of cases) {
      const selection = normalizeEngineSelection({ parent: parent(), walk }, request());
      expect(selection).not.toBeNull();
      expect(selection?.parent.tick).toBe(950);
      expect(selection?.walk).toBeUndefined();
    }
  });

  it("treats a selection that is not an object as unavailable", () => {
    expect(normalizeEngineSelection("root", request())).toBeNull();
    expect(normalizeEngineSelection([], request())).toBeNull();
  });
});
