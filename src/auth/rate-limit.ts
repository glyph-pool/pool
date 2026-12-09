import Redis from "ioredis";
import { env } from "../config.ts";

/**
 * Shared auth rate limiting.
 *
 * Better Auth keys its built-in limits by IP and path. Glyph adds the account
 * dimension in `app.ts` by calling `consumeRateLimit` directly, so sign-in
 * attempts are bounded per IP+username as well as per IP.
 *
 * Redis is the only backend. An unavailable cache fails authentication
 * closed instead of silently reverting to per-process counters.
 */
const KEY_PREFIX = "glyph:rate:auth:";

// Fixed-window counter. The TTL is set on creation only, so all calls inside
// one window see the same expiry and cannot extend it by racing.
const CONSUME_SCRIPT = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

export interface RateLimitRule {
  /** Window length in seconds. */
  window: number;
  /** Maximum requests per window. */
  max: number;
}

export interface AuthRateLimitCheck {
  key: string;
  window: number;
  max: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number | null;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

export class RateLimitStorageUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RateLimitStorageUnavailable";
  }
}

let redisClient: Redis | null | undefined;
let redisConnect: Promise<void> | undefined;

function getRedisClient(): Redis | null {
  if (!env.REDIS_URL) {
    return null;
  }
  if (redisClient === undefined) {
    redisClient = new Redis(env.REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 2_000,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
    });
  }
  return redisClient;
}

async function getConnectedRedisClient(): Promise<Redis | null> {
  const client = getRedisClient();
  if (!client) {
    return null;
  }
  if (client.status === "wait" || client.status === "end") {
    redisConnect ??= client.connect().finally(() => {
      redisConnect = undefined;
    });
    await redisConnect;
  }
  return client;
}

/** Atomically record one request against a key and return the window state. */
export async function consumeRateLimit(
  key: string,
  rule: RateLimitRule,
): Promise<RateLimitDecision> {
  const ttlMs = Math.max(1, Math.ceil(rule.window * 1_000));
  let reply: unknown;
  try {
    const client = await getConnectedRedisClient();
    if (!client) {
      throw new RateLimitStorageUnavailable("REDIS_URL is not configured");
    }
    reply = await client.eval(CONSUME_SCRIPT, 1, `${KEY_PREFIX}${key}`, String(ttlMs));
  } catch (error) {
    throw new RateLimitStorageUnavailable("Auth rate limit storage is unavailable", {
      cause: error,
    });
  }

  if (!Array.isArray(reply) || reply.length < 2) {
    throw new RateLimitStorageUnavailable("Auth rate limit storage returned an invalid reply");
  }
  const count = Number(reply[0]);
  const remainingTtlMs = Number(reply[1]);
  if (!Number.isFinite(count) || !Number.isFinite(remainingTtlMs)) {
    throw new RateLimitStorageUnavailable("Auth rate limit storage returned an invalid reply");
  }

  const allowed = count <= rule.max;
  const resetSeconds = Math.max(0, Math.ceil(remainingTtlMs / 1_000));
  return {
    allowed,
    retryAfterSeconds: allowed ? null : Math.max(1, resetSeconds),
    limit: rule.max,
    remaining: Math.max(0, rule.max - count),
    resetSeconds,
  };
}

/**
 * Per-IP and per-IP+username checks for the auth routes. Sign-in gets an
 * account-scoped budget plus an hourly IP ceiling; sign-up is IP-only because
 * the account does not exist yet.
 */
export function authRateLimitChecks(
  path: string,
  ip: string,
  username: string | null,
): AuthRateLimitCheck[] {
  if (path === "/api/auth/sign-in/username") {
    const checks: AuthRateLimitCheck[] = [];
    if (username) {
      checks.push({ key: `sign-in:ip-user:${ip}:${username}`, window: 300, max: 10 });
    }
    checks.push({ key: `sign-in:ip:${ip}`, window: 3600, max: 50 });
    return checks;
  }
  if (path === "/api/auth/sign-up/email") {
    return [{ key: `sign-up:ip:${ip}`, window: 3600, max: 5 }];
  }
  return [];
}

/** Better Auth custom storage adapter; structurally matches BetterAuthRateLimitStorage. */
export const betterAuthRateLimitStorage = {
  consume: async (key: string, rule: RateLimitRule) => {
    const decision = await consumeRateLimit(`better-auth:${key}`, rule);
    return { allowed: decision.allowed, retryAfter: decision.retryAfterSeconds };
  },
};

/** Redis connectivity for readiness; absence is reported separately. */
export async function isRedisReachable(): Promise<boolean> {
  try {
    const client = await getConnectedRedisClient();
    if (!client) {
      return true;
    }
    await client.ping();
    return true;
  } catch {
    return false;
  }
}
