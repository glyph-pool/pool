import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pack } from "msgpackr";
import { describe, expect, it } from "vitest";
import {
  decodeMessage,
  encodeMessage,
  encodeMessagePack,
  GppError,
  parsePayload,
  toJsonProjection,
  ULID_PATTERN,
  ulid,
} from "./index.ts";

const FIXTURE_DIR =
  process.env.PROTOCOL_FIXTURES !== undefined
    ? resolve(process.env.PROTOCOL_FIXTURES)
    : new URL("../../../protocol/fixtures/", import.meta.url).pathname;

interface FixtureMessage {
  direction: string;
  payloadSchema: string;
  message: { v: number; type: string; id: string; ts: number; payload: Record<string, unknown> };
  msgpack: { hex: string; bytes: number };
}

interface Fixture {
  fixture: string;
  specVersion: string;
  messages: FixtureMessage[];
}

function fixtureFiles(): string[] {
  return readdirSync(FIXTURE_DIR)
    .filter((file) => file.endsWith(".json") && file !== "index.json")
    .sort();
}

function readFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as Fixture;
}

function binary(value: unknown): Uint8Array {
  if (typeof value !== "string") throw new Error("expected a base64 JSON projection");
  return new Uint8Array(Buffer.from(value, "base64"));
}

/** The inverse of `toJsonProjection` for the binary fields in the registry. */
function fromJsonProjection(message: FixtureMessage["message"]): unknown {
  const clone = structuredClone(message) as {
    v: number;
    type: string;
    id: string;
    ts: number;
    payload: Record<string, unknown>;
  };
  if (clone.type === "job") {
    const payload = clone.payload as {
      anchor: { digest: unknown };
      seed: unknown;
      parent: { ann: unknown };
      task: { topologyHash: unknown; dataHash: unknown; artifactSha256: unknown };
    };
    payload.anchor.digest = binary(payload.anchor.digest);
    payload.seed = binary(payload.seed);
    payload.parent.ann = binary(payload.parent.ann);
    payload.task.topologyHash = binary(payload.task.topologyHash);
    payload.task.dataHash = binary(payload.task.dataHash);
    payload.task.artifactSha256 = binary(payload.task.artifactSha256);
  }
  if (clone.type === "share") {
    clone.payload.solution = binary(clone.payload.solution);
  }
  return clone;
}

function expectCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`expected ${code}`);
}

describe("GPP/1 codec conformance", () => {
  for (const file of fixtureFiles()) {
    const fixture = readFixture(file);
    it(`decodes and re-encodes ${fixture.fixture} exactly`, () => {
      expect(fixture.messages.length).toBeGreaterThan(0);
      for (const message of fixture.messages) {
        const bytes = Uint8Array.from(Buffer.from(message.msgpack.hex, "hex"));
        const decoded = decodeMessage(bytes);

        expect(decoded.size).toBe(message.msgpack.bytes);
        expect(toJsonProjection(decoded.envelope)).toEqual(message.message);

        const encoded = encodeMessage(decoded.envelope);
        expect(Buffer.from(encoded).toString("hex")).toBe(message.msgpack.hex);
        expect(encoded.byteLength).toBe(message.msgpack.bytes);
      }
    });
  }

  it("reproduces canonical bytes from the JSON projection", () => {
    for (const file of fixtureFiles()) {
      for (const message of readFixture(file).messages) {
        const bytes = encodeMessagePack(fromJsonProjection(message.message));
        expect(Buffer.from(bytes).toString("hex")).toBe(message.msgpack.hex);
      }
    }
  });

  it("rejects duplicate map keys", () => {
    const duplicate = Uint8Array.from([0x82, 0xa1, 0x61, 0x01, 0xa1, 0x61, 0x02]);
    expectCode(() => decodeMessage(duplicate), "PROTOCOL_VIOLATION");
  });

  it("rejects floats", () => {
    const message = {
      v: 1,
      type: "ping",
      id: ulid(),
      ts: 1,
      payload: { nonce: 1.5 },
    };
    const bytes = new Uint8Array(pack(message));
    expectCode(() => decodeMessage(bytes), "PROTOCOL_VIOLATION");
  });

  it("rejects extension values", () => {
    const withExtension = Uint8Array.from([0x81, 0xa1, 0x61, 0xd4, 0x00, 0x00]);
    expectCode(() => decodeMessage(withExtension), "PROTOCOL_VIOLATION");
  });

  it("rejects trailing bytes", () => {
    const fixture = readFixture("ping.json");
    const message = fixture.messages[0];
    if (!message) throw new Error("ping fixture missing");
    const bytes = Uint8Array.from(Buffer.from(message.msgpack.hex, "hex"));
    const trailing = new Uint8Array(bytes.byteLength + 1);
    trailing.set(bytes);
    expectCode(() => decodeMessage(trailing), "PROTOCOL_VIOLATION");
  });

  it("enforces the per-type size limit", () => {
    const oversized = {
      v: 1,
      type: "welcome",
      id: ulid(),
      ts: 1,
      payload: { padding: "x".repeat(9_000) },
    };
    const bytes = encodeMessagePack(oversized);
    expectCode(() => decodeMessage(bytes), "FRAME_TOO_LARGE");
  });

  it("rejects unsupported envelope majors", () => {
    const message = { v: 2, type: "ping", id: ulid(), ts: 1, payload: { nonce: 1 } };
    expectCode(() => decodeMessage(encodeMessagePack(message)), "VERSION_UNSUPPORTED");
  });

  it("reports unknown message types without inventing semantics", () => {
    const message = { v: 1, type: "mystery", id: ulid(), ts: 1, payload: {} };
    try {
      decodeMessage(encodeMessagePack(message));
      throw new Error("expected UNKNOWN_TYPE");
    } catch (error) {
      expect(error).toBeInstanceOf(GppError);
      expect(error).toMatchObject({ code: "UNKNOWN_TYPE", closeCode: undefined });
    }
  });

  it("requires rig credentials on hello", () => {
    const base = {
      protocolVersion: "1.0.0",
      client: { name: "glyph-tui", version: "0.1.0", platform: "linux" },
      capabilities: ["gpp/resume-1"],
    };
    expectCode(() => parsePayload("hello", { ...base, auth: {} }), "AUTH_REQUIRED");
    expect(() => parsePayload("hello", { ...base, auth: { rigToken: "gpr_test" } })).not.toThrow();
  });

  it("validates the optional hello accounting mode", () => {
    const base = {
      protocolVersion: "1.0.0",
      client: { name: "glyph-tui", version: "0.1.0", platform: "linux" },
      capabilities: [],
      auth: { rigToken: "gpr_test" },
    };
    expect(parsePayload("hello", { ...base, accountingMode: "solo" })).toMatchObject({
      accountingMode: "solo",
    });
    expect(parsePayload("hello", { ...base, accountingMode: "pplns" })).toMatchObject({
      accountingMode: "pplns",
    });
    expect(() => parsePayload("hello", { ...base, accountingMode: "mixed" })).toThrow(
      /accountingMode/,
    );
  });

  it("rejects a non-canonical uint64 decimal", () => {
    try {
      parsePayload("share", {
        shareId: "0192f3a4-5b6c-7d8e-9f01-23456789abcd",
        jobId: ulid(),
        nonce: "01",
        solution: new Uint8Array(32).fill(1),
      });
      throw new Error("expected INVALID_PAYLOAD");
    } catch (error) {
      expect(error).toMatchObject({ name: "PayloadValidationError" });
      expect((error as Error).message).toContain("nonce");
    }
  });

  it("requires a full 32-byte Qubic nonce as the solution", () => {
    try {
      parsePayload("share", {
        shareId: "0192f3a4-5b6c-7d8e-9f01-23456789abcd",
        jobId: ulid(),
        nonce: "1",
        solution: new Uint8Array(31),
      });
      throw new Error("expected a payload rejection");
    } catch (error) {
      expect(error).toMatchObject({ name: "PayloadValidationError" });
      expect((error as Error).message).toContain("32-byte");
    }
    expect(() =>
      parsePayload("share", {
        shareId: "0192f3a4-5b6c-7d8e-9f01-23456789abcd",
        jobId: ulid(),
        nonce: "1",
        solution: new Uint8Array(32),
      }),
    ).not.toThrow();
  });

  it("generates canonical ULIDs", () => {
    for (let index = 0; index < 50; index += 1) {
      expect(ulid()).toMatch(ULID_PATTERN);
    }
  });

  it("normalizes optional hashrate device telemetry", () => {
    const payload = parsePayload("hashrate", {
      sampledAt: 1_765_278_005_000,
      windowMs: 1_000,
      hashesPerSecond: "123.4",
      devices: [
        {
          id: "cpu",
          hashesPerSecond: "0.0",
          kind: "cpu",
          model: "AMD Ryzen 9 7950X",
          utilizationPercent: "42.5",
          temperatureC: "61.0",
          powerW: "125.3",
          coreClockMhz: 5_200,
          threads: 32,
        },
        {
          id: "gpu0",
          hashesPerSecond: "123.4",
          kind: "gpu",
          utilizationPercent: "98",
          temperatureC: "72.0",
          powerW: "410.5",
          fanPercent: "55.0",
          fanRpm: 1_450,
          memoryClockMhz: 10_501,
          memoryUsedMb: 2_048,
          memoryTotalMb: 24_576,
        },
      ],
    });
    expect(payload.devices?.[0]).toMatchObject({
      kind: "cpu",
      model: "AMD Ryzen 9 7950X",
      utilizationPercent: 42.5,
      temperatureC: 61,
      powerW: 125.3,
      coreClockMhz: 5_200,
      threads: 32,
    });
    expect(payload.devices?.[1]).toMatchObject({
      utilizationPercent: 98,
      fanPercent: 55,
      fanRpm: 1_450,
      memoryClockMhz: 10_501,
      memoryUsedMb: 2_048,
      memoryTotalMb: 24_576,
    });
    expect(payload.devices?.[0]).not.toHaveProperty("fanRpm");

    expect(() =>
      parsePayload("hashrate", {
        sampledAt: 1_765_278_005_000,
        windowMs: 1_000,
        hashesPerSecond: "1",
        devices: [{ id: "cpu", hashesPerSecond: "1", utilizationPercent: "142.5" }],
      }),
    ).toThrow();
  });

  it("normalizes miner details and drops malformed ones", () => {
    const payload = parsePayload("hashrate", {
      sampledAt: 1_765_278_005_000,
      windowMs: 1_000,
      hashesPerSecond: "123.4",
      details: {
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
        rttMs: "42.5",
      },
    });
    expect(payload.details).toEqual({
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
    });

    const malformed = parsePayload("hashrate", {
      sampledAt: 1_765_278_005_000,
      windowMs: 1_000,
      hashesPerSecond: "1",
      details: { phase: "paused", rttMs: 42.5 },
    });
    expect(malformed.details).toBeUndefined();
  });
});
