import { describe, expect, it } from "vitest";
import { shareWeightV2 } from "./weighting.ts";

const base = { poolThreshold: 4350n, parentDepth: 0, parentShift: 0 } as const;

describe("weighted solutions v2", () => {
  it("rewards lower error and higher shift", () => {
    const good = shareWeightV2({ ...base, score: 4100n, shift: 2 });
    const worseScore = shareWeightV2({ ...base, score: 4300n, shift: 2 });
    const worseShift = shareWeightV2({ ...base, score: 4100n, shift: 0 });
    expect(good.weight > worseScore.weight).toBe(true);
    expect(good.weight > worseShift.weight).toBe(true);
  });

  it("rewards progress over the parent and deeper descent", () => {
    const progress = shareWeightV2({
      ...base,
      score: 4100n,
      shift: 1,
      parentScore: 4300n,
      parentShift: 0,
      parentDepth: 64,
    });
    const flat = shareWeightV2({ ...base, score: 4100n, shift: 1 });
    expect(progress.weight > flat.weight).toBe(true);
    expect(progress.breakdown.errorGain).toBe("200");
    expect(progress.breakdown.parentDepth).toBe(64);
  });

  it("never produces a zero weight", () => {
    const result = shareWeightV2({
      ...base,
      score: 4350n,
      shift: 0,
      parentScore: 4350n,
      parentShift: 0,
      parentDepth: 0,
    });
    expect(result.weight).toBe(1n);
  });
});
