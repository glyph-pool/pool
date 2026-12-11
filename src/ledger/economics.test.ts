import { describe, expect, it } from "vitest";
import { applyTreasuryFee, epochRevenue, seatRevenue, TREASURY_FEE_BPS } from "./economics.ts";

describe("epoch economics", () => {
  it("routes issuance through SWATCH, CCF and QEARN per seat", () => {
    expect(seatRevenue(243)).toBe(268_701_925n);
    expect(seatRevenue(226)).toBe(1_194_230_769n);
    expect(epochRevenue(243, 28)).toBe(268_701_925n * 28n);
  });

  it("applies the treasury fee without losing units", () => {
    const gross = 1_000_000n;
    expect(applyTreasuryFee(gross)).toEqual({ fee: 60_000n, net: 940_000n });
    expect(TREASURY_FEE_BPS).toBe(600);
    const split = applyTreasuryFee(123_457n, 600);
    expect(split.fee + split.net).toBe(123_457n);
  });

  it("never counts a future route as active", () => {
    expect(
      seatRevenue(100, 1_000_000n, 1, [
        { destination: "supply_watcher", millionthAmount: 500_000, firstEpoch: 200 },
      ]),
    ).toBe(1_000_000n);
  });
});
