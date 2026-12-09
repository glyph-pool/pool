import { describe, expect, it } from "vitest";
import { authRateLimitChecks, consumeRateLimit } from "../src/auth/rate-limit.ts";

describe("auth rate limit rules", () => {
  it("limits sign-in per IP and username plus an hourly IP ceiling", () => {
    const checks = authRateLimitChecks("/api/auth/sign-in/username", "203.0.113.9", "alice");
    expect(checks).toEqual([
      { key: "sign-in:ip-user:203.0.113.9:alice", window: 300, max: 10 },
      { key: "sign-in:ip:203.0.113.9", window: 3600, max: 50 },
    ]);
  });

  it("falls back to the IP ceiling when the body has no username", () => {
    expect(authRateLimitChecks("/api/auth/sign-in/username", "203.0.113.9", null)).toEqual([
      { key: "sign-in:ip:203.0.113.9", window: 3600, max: 50 },
    ]);
  });

  it("limits sign-up per IP and ignores unrelated paths", () => {
    expect(authRateLimitChecks("/api/auth/sign-up/email", "203.0.113.9", "alice")).toEqual([
      { key: "sign-up:ip:203.0.113.9", window: 3600, max: 5 },
    ]);
    expect(authRateLimitChecks("/api/auth/get-session", "203.0.113.9", null)).toEqual([]);
  });
});

describe.skipIf(!process.env.REDIS_URL)("Redis rate limit storage", () => {
  it("counts atomically and rejects requests past the limit", async () => {
    const key = `test:${crypto.randomUUID()}`;
    const rule = { window: 10, max: 2 };

    const first = await consumeRateLimit(key, rule);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(1);

    const second = await consumeRateLimit(key, rule);
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(0);

    const third = await consumeRateLimit(key, rule);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterSeconds).toBeGreaterThan(0);
  });
});
