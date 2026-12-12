import { describe, expect, it } from "vitest";
import {
  type AdmissionRedisClient,
  createMemoryHandshakeAdmission,
  createRedisHandshakeAdmission,
  HANDSHAKE_IP_RULE,
  HANDSHAKE_USER_RULE,
} from "./admission.ts";

describe("GPP/1 handshake admission", () => {
  it("limits handshakes per IP and resets after the window", async () => {
    let current = 0;
    const limiter = createMemoryHandshakeAdmission(() => current);
    for (let attempt = 1; attempt <= HANDSHAKE_IP_RULE.limit; attempt += 1) {
      await expect(limiter.consume("ip", "203.0.113.9")).resolves.toMatchObject({
        allowed: true,
      });
    }
    const denied = await limiter.consume("ip", "203.0.113.9");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);

    current = 60_000;
    await expect(limiter.consume("ip", "203.0.113.9")).resolves.toMatchObject({ allowed: true });
  });

  it("keeps the per-user budget separate from the per-IP budget", async () => {
    const limiter = createMemoryHandshakeAdmission();
    for (let attempt = 1; attempt <= HANDSHAKE_USER_RULE.limit; attempt += 1) {
      await expect(limiter.consume("user", "user-1")).resolves.toMatchObject({ allowed: true });
    }
    await expect(limiter.consume("user", "user-1")).resolves.toMatchObject({ allowed: false });
    await expect(limiter.consume("ip", "user-1")).resolves.toMatchObject({ allowed: true });
  });

  it("uses hashed keys in shared storage and reports the window decision", async () => {
    const calls: unknown[][] = [];
    const allowed: AdmissionRedisClient = {
      async eval(_script, _numKeys, ...args) {
        calls.push(args);
        return [1, 60_000];
      },
    };
    await expect(
      createRedisHandshakeAdmission(allowed).consume("ip", "198.51.100.4"),
    ).resolves.toEqual({
      allowed: true,
      retryAfterMs: 0,
    });
    expect(JSON.stringify(calls)).not.toContain("198.51.100.4");

    const limited: AdmissionRedisClient = {
      async eval() {
        return [HANDSHAKE_USER_RULE.limit + 1, 45_000];
      },
    };
    await expect(createRedisHandshakeAdmission(limited).consume("user", "u")).resolves.toEqual({
      allowed: false,
      retryAfterMs: 45_000,
    });
  });

  it("fails closed when shared storage is unavailable or malformed", async () => {
    const broken: AdmissionRedisClient = {
      async eval() {
        throw new Error("redis down");
      },
    };
    await expect(createRedisHandshakeAdmission(broken).consume("ip", "k")).resolves.toMatchObject({
      allowed: false,
      unavailable: true,
    });

    const malformed: AdmissionRedisClient = {
      async eval() {
        return "not-a-window";
      },
    };
    await expect(
      createRedisHandshakeAdmission(malformed).consume("user", "k"),
    ).resolves.toMatchObject({ allowed: false, unavailable: true });
  });
});
