import { describe, expect, it } from "vitest";
import { craftSpec, randomSalt, walkNonce } from "./nonce.ts";
import type { DescentDesign } from "./types.ts";

describe("walkNonce", () => {
  it("encodes the walk shape, counter and salt", () => {
    const nonce = walkNonce(1, 0, 0n, 0n);

    expect(nonce).toHaveLength(32);
    expect(nonce[0]).toBe(1);
    expect(nonce[1]).toBe(0x21);
    expect(nonce[2]).toBe(0);
    expect([...nonce.slice(3)]).toEqual(new Array(29).fill(0));
  });

  it("writes the counter and salt little endian", () => {
    const nonce = walkNonce(10, 36, 0x0102030405060708n, 0x1122334455667788n);

    expect(nonce[1]).toBe(0x2a);
    expect(nonce[2]).toBe(36);
    expect([...nonce.slice(8, 16)]).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect([...nonce.slice(16, 24)]).toEqual([0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11]);
    expect([...nonce.slice(24)]).toEqual(new Array(8).fill(0));
  });

  it("rejects out-of-range walk shapes and oversized values", () => {
    expect(() => walkNonce(16, 0, 0n, 0n)).toThrow(/L/);
    expect(() => walkNonce(1, 256, 0n, 0n)).toThrow(/K/);
    expect(() => walkNonce(1, 0, 1n << 64n, 0n)).toThrow(/uint64/);
    expect(() => walkNonce(1, 0, 0n, -1n)).toThrow(/uint64/);
  });

  it("matches the reference byte layout", () => {
    expect(walkNonce(1, 1, 1n, 2n)).toEqual(
      new Uint8Array([
        1, 0x21, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0,
      ]),
    );
  });
});

describe("craftSpec", () => {
  const design: DescentDesign = {
    kind: "cut",
    moves: [{ slot: 30, target: 9 }],
    predictedError: 3_900,
    predictedShift: 0,
    note: "readers 2->1",
  };

  it("encodes a one-move cut as an exploit walk spec", () => {
    expect(craftSpec(design)).toBe("seq:1000:0:30:9");
  });

  it("joins ordered moves", () => {
    expect(
      craftSpec({
        ...design,
        moves: [
          { slot: 1, target: 2 },
          { slot: 3, target: 4 },
        ],
      }),
    ).toBe("seq:1000:0:1:2,3:4");
  });

  it("rejects a design with no moves", () => {
    expect(() => craftSpec({ ...design, moves: [] })).toThrow(/at least one move/);
  });
});

describe("randomSalt", () => {
  it("stays inside the 62-bit salt range", () => {
    for (let index = 0; index < 32; index += 1) {
      const salt = randomSalt();
      expect(typeof salt).toBe("bigint");
      expect(salt).toBeGreaterThanOrEqual(0n);
      expect(salt).toBeLessThan(1n << 62n);
    }
  });
});
