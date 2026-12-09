import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Every rig credential starts with this marker; it is safe to display. */
export const RIG_TOKEN_PREFIX = "gpr_";

/** 32 random bytes encode to 43 unpadded base64url characters. */
const RIG_TOKEN_BODY_LENGTH = 43;
const RIG_TOKEN_PATTERN = new RegExp(
  `^${RIG_TOKEN_PREFIX}[A-Za-z0-9_-]{${RIG_TOKEN_BODY_LENGTH}}$`,
);

/**
 * The stored prefix is long enough to identify a credential in support flows
 * (roughly 36 bits of the random body) and far too short to reconstruct it.
 */
const STORED_PREFIX_LENGTH = 12;

export interface RigToken {
  /** Full plaintext credential. Returned to the caller exactly once. */
  token: string;
  /** Display-safe prefix stored in the database. */
  prefix: string;
  /** SHA-256 of the full credential, hex encoded. */
  hash: string;
}

export function generateRigToken(): RigToken {
  const token = `${RIG_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return {
    token,
    prefix: token.slice(0, STORED_PREFIX_LENGTH),
    hash: hashRigToken(token),
  };
}

/** Reject obvious garbage before touching the database. */
export function isRigTokenShape(token: string): boolean {
  return RIG_TOKEN_PATTERN.test(token);
}

export function hashRigToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Compare a computed hash with the stored hash without early exit.
 *
 * The unique token-hash index already selects the row; this guards the
 * application-level comparison and tolerates malformed stored values instead of
 * throwing from `timingSafeEqual`.
 */
export function rigTokenHashesEqual(storedHash: string, computedHash: string): boolean {
  const stored = Buffer.from(storedHash, "hex");
  const computed = Buffer.from(computedHash, "hex");
  return stored.length === computed.length && timingSafeEqual(stored, computed);
}
