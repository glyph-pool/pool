import { describe, expect, it } from "vitest";
import { NETWORK_BYTES, NETWORK_POPULATION, rank, SLOTS, shapeAnn, withMoves } from "./ann.ts";

function setSource(
  ann: Uint8Array,
  neuron: number,
  sources: readonly [number, number, number],
): void {
  for (let k = 0; k < 3; k += 1) {
    const slot = neuron * 3 + k;
    const source = sources[k] as number;
    ann[slot * 2] = source & 0xff;
    ann[slot * 2 + 1] = source >> 8;
  }
}

describe("shapeAnn", () => {
  it("finds the control closure and the reader slots of a coupled network", () => {
    const ann = new Uint8Array(NETWORK_BYTES);
    setSource(ann, 10, [20, 5, 7]);
    setSource(ann, 20, [3, 4, 6]);
    for (const neuron of [3, 4, 5, 6, 7]) setSource(ann, neuron, [neuron, neuron, neuron]);

    const shape = shapeAnn(ann, 10, 20);

    expect(shape.coupled).toBe(true);
    expect(shape.core).toBe(7);
    expect(shape.cone).toBe(0);
    expect(shape.readers).toBe(1);
    expect(shape.readerSlots).toEqual([30]);
    expect(shape.coreNeurons).toEqual(new Set([10, 20, 3, 4, 5, 6, 7]));
    expect(shape.coneNeurons.size).toBe(0);
    expect(shape.free).toBe(NETWORK_POPULATION - 7);
  });

  it("finds a decoupled network's readout cone", () => {
    const ann = new Uint8Array(NETWORK_BYTES);
    setSource(ann, 10, [1, 2, 3]);
    setSource(ann, 20, [4, 5, 6]);
    for (const neuron of [1, 2, 3, 4, 5, 6]) setSource(ann, neuron, [neuron, neuron, neuron]);

    const shape = shapeAnn(ann, 10, 20);

    expect(shape.coupled).toBe(false);
    expect(shape.core).toBe(4);
    expect(shape.cone).toBe(4);
    expect(shape.readers).toBe(0);
    expect(shape.readerSlots).toEqual([]);
    expect(shape.coreNeurons).toEqual(new Set([10, 1, 2, 3]));
    expect(shape.coneNeurons).toEqual(new Set([20, 4, 5, 6]));
    expect(shape.free).toBe(NETWORK_POPULATION - 8);
  });

  it("rejects networks of the wrong size", () => {
    expect(() => shapeAnn(new Uint8Array(NETWORK_BYTES - 1), 0, 1)).toThrow(/34816/);
  });
});

describe("withMoves", () => {
  it("rewires only the moved slot and leaves the input untouched", () => {
    const ann = new Uint8Array(NETWORK_BYTES);
    setSource(ann, 10, [1, 2, 3]);
    for (const neuron of [1, 2, 3]) setSource(ann, neuron, [neuron, neuron, neuron]);
    const before = ann.slice();

    const next = withMoves(ann, [{ slot: 30, target: 291 }]);

    expect(ann).toEqual(before);
    expect(next).not.toBe(ann);
    expect(next.byteLength).toBe(NETWORK_BYTES);
    expect(next[60]).toBe(0x23);
    expect(next[61]).toBe(0x01);
    for (let index = 0; index < NETWORK_BYTES; index += 1) {
      if (index === 60 || index === 61) continue;
      expect(next[index]).toBe(before[index]);
    }
    const shape = shapeAnn(next, 10, 20);
    expect(shape.coupled).toBe(false);
    expect(shape.coreNeurons.has(291)).toBe(true);
    expect(SLOTS).toBe(3_072);
  });

  it("rejects an out-of-range slot", () => {
    expect(() => withMoves(new Uint8Array(NETWORK_BYTES), [{ slot: SLOTS, target: 1 }])).toThrow(
      /slot/,
    );
  });
});

describe("rank", () => {
  it("weights one shift above any error change", () => {
    expect(rank(5_000, 0)).toBe(5_000);
    expect(rank(5_000, 1)).toBe(-95_000);
    expect(rank(1, 1)).toBe(-99_999);
    expect(rank(9_999, 1)).toBeLessThan(rank(0, 0));
  });
});
