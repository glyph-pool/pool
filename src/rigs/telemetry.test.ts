import { describe, expect, it } from "vitest";
import type { RigTelemetryRow } from "../jobs/schema.ts";
import { aggregateRigTelemetryRows } from "./service.ts";

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const RIG_ID = "0190f4a8-2f9f-7b3c-8f31-9d0c2f3a4b5c";

function lane(overrides: Partial<RigTelemetryRow> = {}): RigTelemetryRow {
  return {
    rigId: RIG_ID,
    lane: 0,
    sessionId: "session-0",
    epoch: 243,
    sampledAt: new Date(NOW - 1_000),
    windowMs: 1_000,
    hashesPerSecond: "100.0",
    devices: JSON.stringify([{ id: "gpu-0", hashesPerSecond: "100.0" }]),
    details: null,
    backend: "gpu",
    threads: 1,
    jobId: "job-a",
    sharesSubmitted: 5,
    sharesAccepted: 3,
    sharesRejected: 1,
    state: "running",
    errorCode: null,
    errorMessage: null,
    updatedAt: new Date(NOW - 1_000),
    ...overrides,
  };
}

describe("aggregateRigTelemetryRows", () => {
  it("sums live lanes and reports a job id only when every live lane agrees", () => {
    const aggregate = aggregateRigTelemetryRows(
      [
        lane({ lane: 0, hashesPerSecond: "10.5", jobId: "job-a" }),
        lane({ lane: 1, hashesPerSecond: "20.5", jobId: "job-b", devices: "[]" }),
      ],
      NOW,
    );

    expect(aggregate?.hashesPerSecond).toBe("31.0");
    expect(aggregate?.jobId).toBe("multiple");
    expect(aggregate?.shares).toEqual({ submitted: 10, accepted: 6, rejected: 2 });
  });

  it("keeps one job id when all live lanes agree", () => {
    const aggregate = aggregateRigTelemetryRows(
      [lane({ lane: 0 }), lane({ lane: 1, jobId: "job-a" })],
      NOW,
    );
    expect(aggregate?.jobId).toBe("job-a");
  });

  it("exposes one row per live lane with its identity and job", () => {
    const identities = new Map([
      ["0:243", "IDENTITY-ZERO"],
      ["1:243", "IDENTITY-ONE"],
    ]);
    const aggregate = aggregateRigTelemetryRows(
      [
        lane({ lane: 0, hashesPerSecond: "10.5", jobId: "job-a" }),
        lane({
          lane: 1,
          hashesPerSecond: "20.5",
          jobId: "job-b",
          state: "idle",
          devices: "[]",
        }),
      ],
      NOW,
      identities,
    );

    expect(aggregate?.lanes).toEqual([
      {
        lane: 0,
        identity: "IDENTITY-ZERO",
        jobId: "job-a",
        state: "running",
        hashesPerSecond: "10.5",
        updatedAt: new Date(NOW - 1_000),
      },
      {
        lane: 1,
        identity: "IDENTITY-ONE",
        jobId: "job-b",
        state: "idle",
        hashesPerSecond: "20.5",
        updatedAt: new Date(NOW - 1_000),
      },
    ]);
  });

  it("counts a fourteen-lane rig and unions its devices", () => {
    const rows = Array.from({ length: 14 }, (_, index) =>
      lane({
        lane: index,
        hashesPerSecond: "10.0",
        devices: JSON.stringify([
          { id: `gpu-${index}`, hashesPerSecond: "10.0" },
          { id: "gpu-shared", hashesPerSecond: "1.0" },
        ]),
      }),
    );

    const aggregate = aggregateRigTelemetryRows(rows, NOW);
    expect(aggregate?.hashesPerSecond).toBe("140.0");
    expect(aggregate?.devices).toHaveLength(15);
    expect(aggregate?.jobId).toBe("job-a");
  });

  it("excludes lanes older than ten seconds from rate but keeps devices for five minutes", () => {
    const aggregate = aggregateRigTelemetryRows(
      [
        lane({ lane: 0, hashesPerSecond: "10.0", updatedAt: new Date(NOW - 2_000) }),
        lane({
          lane: 1,
          hashesPerSecond: "90.0",
          jobId: "job-b",
          devices: JSON.stringify([{ id: "gpu-1", hashesPerSecond: "90.0" }]),
          updatedAt: new Date(NOW - 30_000),
        }),
      ],
      NOW,
    );

    expect(aggregate?.hashesPerSecond).toBe("10.0");
    expect(aggregate?.jobId).toBe("job-a");
    expect(aggregate?.devices.map((device) => device.id).sort()).toEqual(["gpu-0", "gpu-1"]);
    expect(aggregate?.shares).toEqual({ submitted: 5, accepted: 3, rejected: 1 });
  });

  it("keeps the device snapshot but reports zero rate with no live lane", () => {
    const aggregate = aggregateRigTelemetryRows(
      [lane({ lane: 0, updatedAt: new Date(NOW - 60_000), jobId: "job-a" })],
      NOW,
    );

    expect(aggregate?.hashesPerSecond).toBe("0.0");
    expect(aggregate?.jobId).toBeNull();
    expect(aggregate?.shares).toBeNull();
    expect(aggregate?.devices).toHaveLength(1);
  });

  it("returns no telemetry once every lane is older than five minutes", () => {
    expect(
      aggregateRigTelemetryRows([lane({ updatedAt: new Date(NOW - 300_001) })], NOW),
    ).toBeNull();
    expect(aggregateRigTelemetryRows([], NOW)).toBeNull();
  });
});
