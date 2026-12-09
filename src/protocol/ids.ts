import { ULID_SOURCE } from "./constants.ts";

const BASE32 = ULID_SOURCE;

/**
 * Generates a canonical ULID (48-bit millisecond timestamp, 80 random bits).
 * Envelope, session and job IDs are ULIDs on the wire.
 */
export function ulid(now: number = Date.now()): string {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new RangeError("ULID timestamp must be a non-negative safe integer");
  }

  const chars = new Array<string>(26);
  let time = now;
  for (let index = 9; index >= 0; index -= 1) {
    chars[index] = BASE32[time % 32] ?? "0";
    time = Math.floor(time / 32);
  }

  const random = crypto.getRandomValues(new Uint8Array(10));
  let bits = 0n;
  for (const byte of random) {
    bits = (bits << 8n) | BigInt(byte);
  }
  for (let index = 15; index >= 0; index -= 1) {
    chars[10 + index] = BASE32[Number(bits & 31n)] ?? "0";
    bits >>= 5n;
  }

  return chars.join("");
}

/** Opaque, URL-safe resume token. */
export function resumeToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}
