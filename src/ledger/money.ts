import { createHash } from "node:crypto";

/**
 * The bpp9000 score is an error count over the whole frame: `0` is perfect and
 * `8760` is the worst possible score. It is explicitly not a reward value, so
 * a PPLNS weight must invert it. Every transform here is integer-only and
 * deterministic.
 */
export const BPP9000_WINDOW_WIDTH = 8760n;

/** Protocol shift limit (`ANT_MAX_SHIFT`); shift never exceeds this. */
export const MAX_SHIFT = 168;

/** Published, versioned weight formula identifier. */
export const WEIGHT_FORMULA = "bpp9000_quality_v1";

export class LedgerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerValidationError";
  }
}

export function assertNonNegative(value: bigint, label: string): void {
  if (value < 0n) {
    throw new LedgerValidationError(`${label} must not be negative`);
  }
}

/** Parse a decimal integer string without ever touching a float. */
export function parseUnits(
  value: string | number | bigint | null | undefined,
  label: string,
): bigint {
  if (value === null || value === undefined) {
    throw new LedgerValidationError(`${label} is required`);
  }
  if (typeof value === "bigint") {
    assertNonNegative(value, label);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new LedgerValidationError(`${label} must be a safe non-negative integer`);
    }
    return BigInt(value);
  }
  const trimmed = value.trim();
  if (!/^(0|[1-9][0-9]*)$/.test(trimmed)) {
    throw new LedgerValidationError(`${label} must be a non-negative decimal integer`);
  }
  return BigInt(trimmed);
}

export function formatUnits(value: bigint): string {
  return value.toString(10);
}

/**
 * PPLNS weight: `(WINDOW_WIDTH - error) * (shift + 1)` with a positive floor.
 *
 * - lower error (better work) => larger weight;
 * - higher shift (better rank) => larger weight;
 * - a perfect score is the maximum, never zero;
 * - the floor keeps a share at the error ceiling non-zero without rewarding it
 *   more than better work.
 */
export function shareWeight(score: bigint, shift: number): bigint {
  if (score < 0n) {
    throw new LedgerValidationError("score must not be negative");
  }
  if (!Number.isSafeInteger(shift) || shift < 0 || shift > MAX_SHIFT) {
    throw new LedgerValidationError(`shift must be an integer in [0, ${MAX_SHIFT}]`);
  }
  const rawQuality = BPP9000_WINDOW_WIDTH - score;
  const quality = rawQuality > 0n ? rawQuality : 1n;
  return quality * (BigInt(shift) + 1n);
}

/**
 * Proportional integer allocation with deterministic largest-remainder
 * rounding.
 *
 * `total` is split exactly: the returned amounts sum to `total` whenever the
 * weight denominator is positive. Ties on the remainder are broken by ascending
 * user id, so every participant can recompute the outcome.
 */
export function distributeProportional(
  total: bigint,
  weights: ReadonlyMap<string, bigint>,
): Map<string, bigint> {
  assertNonNegative(total, "total");
  const entries = [...weights.entries()]
    .filter(([, weight]) => weight > 0n)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const result = new Map<string, bigint>();
  if (total === 0n || entries.length === 0) {
    return result;
  }

  let denominator = 0n;
  for (const [, weight] of entries) {
    denominator += weight;
  }
  if (denominator <= 0n) {
    return result;
  }

  let allocated = 0n;
  const remainders: Array<{ userId: string; remainder: bigint }> = [];
  for (const [userId, weight] of entries) {
    const product = total * weight;
    const base = product / denominator;
    result.set(userId, base);
    allocated += base;
    remainders.push({ userId, remainder: product % denominator });
  }

  let delta = total - allocated;
  if (delta <= 0n) {
    return result;
  }
  remainders.sort((left, right) => {
    if (left.remainder !== right.remainder) {
      return left.remainder > right.remainder ? -1 : 1;
    }
    return left.userId < right.userId ? -1 : left.userId > right.userId ? 1 : 0;
  });
  for (const { userId } of remainders) {
    if (delta === 0n) break;
    result.set(userId, (result.get(userId) ?? 0n) + 1n);
    delta -= 1n;
  }
  return result;
}

const QUBIC_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const QUBIC_ADDRESS_LENGTH = 60;
const UINT64_MAX = (1n << 64n) - 1n;
const CHECKSUM_MAX = 1n << 18n;

function base26Fragment(value: string, start: number, length: number): bigint {
  // Qubic encodes each fragment least-significant digit first.
  let decoded = 0n;
  for (let index = length - 1; index >= 0; index -= 1) {
    decoded = decoded * 26n + BigInt(QUBIC_ALPHABET.indexOf(value[start + index] ?? ""));
  }
  return decoded;
}

/**
 * A Qubic identity is 60 uppercase letters: four 14-character fragments of a
 * 32-byte public key (little-endian base-26 per 8-byte chunk) followed by four
 * checksum characters derived from an 18-bit KangarooTwelve digest.
 *
 * The checksum cannot be recomputed without the public key, so validation is
 * structural: shape, canonical 8-byte fragments and an in-range checksum
 * fragment. Non-canonical strings that no `getIdentity` output could produce
 * are rejected.
 */
export function isValidQubicAddress(value: string): boolean {
  if (value.length !== QUBIC_ADDRESS_LENGTH) {
    return false;
  }
  for (const character of value) {
    if (QUBIC_ALPHABET.indexOf(character) < 0) {
      return false;
    }
  }
  for (let block = 0; block < 4; block += 1) {
    if (base26Fragment(value, block * 14, 14) > UINT64_MAX) {
      return false;
    }
  }
  return base26Fragment(value, 56, 4) < CHECKSUM_MAX;
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Stable JSON used for request hashes. Keys are sorted recursively and only
 * JSON-representable values are accepted, so the same request always hashes to
 * the same digest regardless of key insertion order.
 */
export function canonicalJson(value: unknown): string {
  const encode = (input: unknown): string => {
    if (input === null || input === undefined) return "null";
    if (typeof input === "bigint") return JSON.stringify(input.toString(10));
    if (typeof input === "number") {
      if (!Number.isFinite(input)) throw new LedgerValidationError("non-finite number");
      return JSON.stringify(input);
    }
    if (typeof input === "string" || typeof input === "boolean") return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map(encode).join(",")}]`;
    if (typeof input === "object") {
      const record = input as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${encode(record[key])}`).join(",")}}`;
    }
    throw new LedgerValidationError("value is not JSON-serialisable");
  };
  return encode(value);
}

export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
