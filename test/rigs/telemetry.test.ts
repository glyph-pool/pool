import { describe, expect, it } from "vitest";
import { parseDetails, parseDevices } from "../../src/rigs/service.ts";

describe("parseDevices", () => {
  it("returns every stored optional hardware field", () => {
    const devices = parseDevices(
      JSON.stringify([
        {
          id: "cpu",
          hashesPerSecond: "0.0",
          kind: "cpu",
          model: "AMD Ryzen 9 7950X",
          utilizationPercent: 42.5,
          temperatureC: 61,
          powerW: 125.3,
          coreClockMhz: 5_200,
          threads: 32,
        },
        {
          id: "gpu0",
          hashesPerSecond: "123.4",
          kind: "gpu",
          utilizationPercent: 98,
          temperatureC: 72,
          powerW: 410.5,
          fanPercent: 55,
          fanRpm: 1_450,
          memoryClockMhz: 10_501,
          memoryUsedMb: 2_048,
          memoryTotalMb: 24_576,
        },
      ]),
    );

    expect(devices).toHaveLength(2);
    expect(devices[0]).toEqual({
      id: "cpu",
      hashesPerSecond: "0.0",
      kind: "cpu",
      model: "AMD Ryzen 9 7950X",
      utilizationPercent: 42.5,
      temperatureC: 61,
      powerW: 125.3,
      coreClockMhz: 5_200,
      threads: 32,
    });
    expect(devices[1]).toMatchObject({
      id: "gpu0",
      fanPercent: 55,
      fanRpm: 1_450,
      memoryClockMhz: 10_501,
      memoryUsedMb: 2_048,
      memoryTotalMb: 24_576,
    });
  });

  it("omits missing and malformed metrics", () => {
    const devices = parseDevices(
      JSON.stringify([
        { id: "cpu", hashesPerSecond: "1", utilizationPercent: 142.5, fanRpm: -1, model: "" },
        { id: "gpu0", hashesPerSecond: "2", kind: "tpu", threads: 1.5 },
        { hashesPerSecond: "3" },
      ]),
    );

    expect(devices).toEqual([
      { id: "cpu", hashesPerSecond: "1" },
      { id: "gpu0", hashesPerSecond: "2" },
    ]);
  });
});

describe("parseDetails", () => {
  it("returns a validated details object", () => {
    const details = {
      algorithm: "bpp9000/1.0.0",
      endpoint: "wss://api.pool.glyphq.org/gpp/v1",
      uptimeSeconds: 3_600,
      attempts: 123_456,
      candidates: 12,
      bestScore: "4100",
      shares: { inflight: 1, queued: 2, stale: 0, duplicates: 0, providerPending: 1 },
      jobDeadline: 1_765_389_600_000,
      phase: "mining",
      poolThreshold: "4350",
      networkThreshold: "3504",
      rttMs: 42.5,
    };

    expect(parseDetails(JSON.stringify(details))).toEqual(details);
  });

  it("drops malformed JSON and out-of-range fields", () => {
    expect(parseDetails(null)).toBeNull();
    expect(parseDetails("{not json")).toBeNull();
    expect(parseDetails(JSON.stringify({ phase: "paused" }))).toBeNull();
    expect(parseDetails(JSON.stringify({ attempts: -1 }))).toBeNull();
    expect(parseDetails(JSON.stringify({ bestScore: 4100 }))).toBeNull();
  });
});
