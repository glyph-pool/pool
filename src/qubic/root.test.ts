import { describe, expect, it, vi } from "vitest";
import {
  cutStepsFor,
  DEFAULT_ROOT_VARIANTS,
  QubicRootVariants,
  type RootShape,
  rootVariants,
} from "./root.ts";

const plain = [{ arms: DEFAULT_ROOT_VARIANTS.plainArms }];

describe("qubic root variants", () => {
  it("offers only plain arms when the root is not coupled", () => {
    expect(rootVariants({ coupled: false, readers: [1, 4, 7] })).toEqual(plain);
  });

  it("offers only plain arms when a coupled root has no readers", () => {
    expect(rootVariants({ coupled: true, readers: [] })).toEqual(plain);
  });

  it("adds a cut walk over the first maxSlots readers", () => {
    expect(rootVariants({ coupled: true, readers: [3, 9, 12, 30, 33] })).toEqual([
      ...plain,
      { arms: [[10, 36, 1]], cut: [3, 9, 12], cutSteps: 2 },
    ]);
  });

  it("cuts only the configured slot count", () => {
    expect(rootVariants({ coupled: true, readers: [1, 2, 3, 4] }, { maxSlots: 2 })).toEqual([
      ...plain,
      { arms: [[10, 36, 1]], cut: [1, 2], cutSteps: 1 },
    ]);
  });

  it("spends one step for up to two slots, two for three, four beyond", () => {
    expect(cutStepsFor(1)).toBe(1);
    expect(cutStepsFor(2)).toBe(1);
    expect(cutStepsFor(3)).toBe(2);
    expect(cutStepsFor(4)).toBe(4);
    expect(cutStepsFor(9)).toBe(4);
  });

  it("keeps the cut walk at least as long as its cut steps", () => {
    const variants = rootVariants(
      { coupled: true, readers: [1, 2, 3, 4] },
      { maxSlots: 4, cutK: 2 },
    );
    expect(variants[1]).toEqual({ arms: [[10, 4, 1]], cut: [1, 2, 3, 4], cutSteps: 4 });
  });

  it("uses configured plain arms and a longer cut arm when cutK is larger", () => {
    const variants = rootVariants(
      { coupled: true, readers: [5, 6, 7] },
      {
        plainArms: [
          [1, 0, 0.9],
          [1, 1, 0.1],
        ],
        cutK: 48,
      },
    );
    expect(variants).toEqual([
      {
        arms: [
          [1, 0, 0.9],
          [1, 1, 0.1],
        ],
      },
      { arms: [[10, 48, 1]], cut: [5, 6, 7], cutSteps: 2 },
    ]);
  });

  it("reads the root shape through the problem hook", () => {
    const shape = vi.fn<(root: { ann: string }) => RootShape>(() => ({
      coupled: true,
      readers: [2, 5],
    }));
    const variants = new QubicRootVariants({ shape });

    expect(variants.variants({ ann: "aa" })).toEqual([
      ...plain,
      { arms: [[10, 36, 1]], cut: [2, 5], cutSteps: 1 },
    ]);
    expect(shape).toHaveBeenCalledWith({ ann: "aa" });
  });
});
