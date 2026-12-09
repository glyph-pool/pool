import { describe, expect, it } from "vitest";
import {
  BPP9000_WINDOW_WIDTH,
  distributeProportional,
  isValidQubicAddress,
  LedgerValidationError,
  MAX_SHIFT,
  shareWeight,
} from "../../src/ledger/money.ts";

describe("PPLNS weight transform", () => {
  it("rewards lower error counts and never inverts the error count", () => {
    const perfect = shareWeight(0n, 0);
    const excellent = shareWeight(1000n, 0);
    const marginal = shareWeight(8000n, 0);
    const ceiling = shareWeight(BPP9000_WINDOW_WIDTH, 0);
    const aboveCeiling = shareWeight(BPP9000_WINDOW_WIDTH + 500n, 0);

    expect(perfect).toBe(BPP9000_WINDOW_WIDTH);
    expect(perfect).toBeGreaterThan(excellent);
    expect(excellent).toBeGreaterThan(marginal);
    expect(marginal).toBeGreaterThan(ceiling);
    expect(ceiling).toBe(1n);
    expect(aboveCeiling).toBe(1n);
  });

  it("is strictly increasing in shift at a fixed score", () => {
    let previous = shareWeight(4000n, 0);
    for (let shift = 1; shift <= MAX_SHIFT; shift += 1) {
      const current = shareWeight(4000n, shift);
      expect(current).toBeGreaterThan(previous);
      previous = current;
    }
  });

  it("keeps the documented formula exact", () => {
    expect(shareWeight(1000n, 2)).toBe((BPP9000_WINDOW_WIDTH - 1000n) * 3n);
    expect(shareWeight(8760n, 0)).toBe(1n);
    expect(shareWeight(0n, MAX_SHIFT)).toBe(BPP9000_WINDOW_WIDTH * BigInt(MAX_SHIFT + 1));
  });

  it("rejects invalid shifts and negative scores", () => {
    expect(() => shareWeight(1n, -1)).toThrow(LedgerValidationError);
    expect(() => shareWeight(1n, MAX_SHIFT + 1)).toThrow(LedgerValidationError);
    expect(() => shareWeight(-1n, 0)).toThrow(LedgerValidationError);
  });
});

describe("deterministic proportional allocation", () => {
  it("conserves the total and uses largest remainders", () => {
    const allocations = distributeProportional(
      100n,
      new Map([
        ["bbb", 2n],
        ["aaa", 1n],
      ]),
    );
    expect(allocations.get("aaa")).toBe(33n);
    expect(allocations.get("bbb")).toBe(67n);
    expect([...allocations.values()].reduce((sum, value) => sum + value, 0n)).toBe(100n);
  });

  it("breaks equal-remainder ties by ascending user id", () => {
    const allocations = distributeProportional(
      1n,
      new Map([
        ["user-z", 1n],
        ["user-a", 1n],
      ]),
    );
    expect(allocations.get("user-a")).toBe(1n);
    expect(allocations.get("user-z")).toBe(0n);
  });

  it("returns nothing when there is no weight and never mints units", () => {
    expect(distributeProportional(100n, new Map()).size).toBe(0);
    const zero = distributeProportional(
      100n,
      new Map([
        ["a", 0n],
        ["b", 0n],
      ]),
    );
    expect(zero.size).toBe(0);
  });

  it("is deterministic across input orders", () => {
    const forward = distributeProportional(
      1_000_000_007n,
      new Map([
        ["a", 17n],
        ["b", 41n],
        ["c", 97n],
      ]),
    );
    const reverse = distributeProportional(
      1_000_000_007n,
      new Map([
        ["c", 97n],
        ["b", 41n],
        ["a", 17n],
      ]),
    );
    expect([...forward.entries()]).toEqual([...reverse.entries()]);
  });
});

describe("Qubic identity validation", () => {
  it("accepts 60-character identities built from canonical fragments", () => {
    expect(isValidQubicAddress("A".repeat(60))).toBe(true);
    expect(isValidQubicAddress(`${"A".repeat(59)}B`)).toBe(true);
    expect(isValidQubicAddress(`${"A".repeat(58)}BA`)).toBe(true);
    expect(isValidQubicAddress("B".repeat(60))).toBe(true);
    expect(isValidQubicAddress("C".repeat(60))).toBe(true);
  });

  it("rejects wrong length, lowercase and out-of-range values", () => {
    expect(isValidQubicAddress("A".repeat(59))).toBe(false);
    expect(isValidQubicAddress("A".repeat(61))).toBe(false);
    expect(isValidQubicAddress(`${"A".repeat(59)}a`)).toBe(false);
    expect(isValidQubicAddress("0".repeat(60))).toBe(false);
    expect(isValidQubicAddress("Z".repeat(60))).toBe(false);
  });
});
