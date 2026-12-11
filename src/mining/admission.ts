import Redis from "ioredis";
import { env } from "../config.ts";
import { sha256Hex } from "./hash.ts";

/**
 * GPP/1 handshake admission control (spec/06-security.md §8).
 *
 * The IP budget is consumed before `server.upgrade`, so a connection flood is
 * rejected with HTTP 429 instead of allocating session state. The user budget
 * is consumed after the rig token resolves, since the credential is the only
 * authenticated identity and it must never travel in the URL.
 *
 * Redis is shared when configured. A configured-but-unreachable cache fails
 * closed: an abuse limit that silently disappears under load is not a limit.
 * Without Redis the runtime keeps a bounded per-process counter, which is
 * correct for the single-instance gateway this repository currently ships.
 */

export type AdmissionScope = "ip" | "user";

export interface AdmissionDecision {
  allowed: boolean;
  /** Lower bound for a retry; zero when the request was admitted. */
  retryAfterMs: number;
  /** The shared store failed, so the caller must fail closed. */
  unavailable?: boolean;
}

export interface HandshakeAdmission {
  consume(scope: AdmissionScope, key: string): Promise<AdmissionDecision>;
}

export interface AdmissionRule {
  limit: number;
  windowMs: number;
}

// A single GPU rig legitimately opens one lane per GPU plus reconnects. The
// old 10/min IP budget rejected the seventh lane with HTTP 429 and sent the
// whole rig into a reconnect loop.
export const HANDSHAKE_IP_RULE: Readonly<AdmissionRule> = { limit: 120, windowMs: 60_000 };
export const HANDSHAKE_USER_RULE: Readonly<AdmissionRule> = { limit: 240, windowMs: 60_000 };

const KEY_PREFIX = "glyph:rate:gpp:handshake:";
const MAX_MEMORY_WINDOWS = 4_096;
const STORAGE_RETRY_MS = 1_000;

// Fixed-window counter. The TTL is set on creation only, so every call inside
// one window sees the same expiry and racing callers cannot extend it.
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

/** Hash the bucket key so shared storage never holds a raw client address. */
function storageKey(scope: AdmissionScope, key: string): string {
  const digest = sha256Hex(new TextEncoder().encode(key)).slice(0, 32);
  return `${KEY_PREFIX}${scope}:${digest}`;
}

function decide(count: number, retryAfterMs: number, rule: AdmissionRule): AdmissionDecision {
  if (count <= rule.limit) {
    return { allowed: true, retryAfterMs: 0 };
  }
  return { allowed: false, retryAfterMs: Math.max(1, retryAfterMs) };
}

interface WindowEntry {
  count: number;
  resetAt: number;
}

/** Per-process fixed-window admission used when no shared cache is configured. */
export function createMemoryHandshakeAdmission(now: () => number = Date.now): HandshakeAdmission {
  const windows = new Map<string, WindowEntry>();

  function prune(current: number): void {
    if (windows.size <= MAX_MEMORY_WINDOWS) return;
    for (const [key, entry] of windows) {
      if (entry.resetAt <= current) windows.delete(key);
    }
    if (windows.size > MAX_MEMORY_WINDOWS) windows.clear();
  }

  return {
    async consume(scope, key) {
      const rule = scope === "ip" ? HANDSHAKE_IP_RULE : HANDSHAKE_USER_RULE;
      const current = now();
      prune(current);
      const bucket = `${scope}:${key}`;
      let entry = windows.get(bucket);
      if (entry === undefined || entry.resetAt <= current) {
        entry = { count: 0, resetAt: current + rule.windowMs };
        windows.set(bucket, entry);
      }
      entry.count += 1;
      return decide(entry.count, entry.resetAt - current, rule);
    },
  };
}

/** Minimal Redis surface used by the shared limiter; injectable for tests. */
export interface AdmissionRedisClient {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

/** Shared limiter; any store failure is surfaced as `unavailable` (fail closed). */
export function createRedisHandshakeAdmission(
  client: AdmissionRedisClient,
  ensureConnected: () => Promise<void> = async () => {},
): HandshakeAdmission {
  return {
    async consume(scope, key) {
      const rule = scope === "ip" ? HANDSHAKE_IP_RULE : HANDSHAKE_USER_RULE;
      let reply: unknown;
      try {
        await ensureConnected();
        reply = await client.eval(CONSUME_SCRIPT, 1, storageKey(scope, key), String(rule.windowMs));
      } catch {
        return { allowed: false, retryAfterMs: STORAGE_RETRY_MS, unavailable: true };
      }

      if (!Array.isArray(reply) || reply.length < 2) {
        return { allowed: false, retryAfterMs: STORAGE_RETRY_MS, unavailable: true };
      }
      const count = Number(reply[0]);
      const ttlMs = Number(reply[1]);
      if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) {
        return { allowed: false, retryAfterMs: STORAGE_RETRY_MS, unavailable: true };
      }
      return decide(count, ttlMs, rule);
    },
  };
}

let redisClient: Redis | null | undefined;
let redisConnect: Promise<void> | undefined;

function getRedisClient(): Redis | null {
  if (!env.REDIS_URL) return null;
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

async function ensureRedisConnected(client: Redis): Promise<void> {
  if (client.status === "wait" || client.status === "end") {
    redisConnect ??= client.connect().finally(() => {
      redisConnect = undefined;
    });
    await redisConnect;
  }
}

/** Shared Redis admission when configured; bounded memory otherwise. */
export function createHandshakeAdmission(): HandshakeAdmission {
  const client = getRedisClient();
  if (!client) return createMemoryHandshakeAdmission();
  return createRedisHandshakeAdmission(client, () => ensureRedisConnected(client));
}
