import type { DescentDesign } from "./types.ts";

export const NONCE_BYTES = 32;

const UINT64_MAX = (1n << 64n) - 1n;
const SALT_MASK = (1n << 62n) - 1n;
/** Mode prefix of the reference walk: byte 0 = 1, byte 1 = (mode << 4) | L. */
const WALK_MODE = 2;

function littleEndian(value: bigint): Uint8Array {
  if (value < 0n || value > UINT64_MAX) {
    throw new RangeError("nonce counter and salt must fit in a uint64");
  }
  const bytes = new Uint8Array(8);
  let rest = value;
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return bytes;
}

/**
 * The 32-byte nonce the network hashes for a walk. Bytes 0..2 select the walk
 * shape, 8..16 carry the counter and 16..24 the salt, both little endian.
 */
export function walkNonce(l: number, k: number, counter: bigint, salt: bigint): Uint8Array {
  if (!Number.isInteger(l) || l < 0 || l > 0x0f) {
    throw new RangeError("walk length L must be an integer in 0..15");
  }
  if (!Number.isInteger(k) || k < 0 || k > 0xff) {
    throw new RangeError("walk explore count K must be an integer in 0..255");
  }
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce[0] = 1;
  nonce[1] = (WALK_MODE << 4) | l;
  nonce[2] = k;
  nonce.set(littleEndian(counter), 8);
  nonce.set(littleEndian(salt), 16);
  return nonce;
}

/** Craft spec for a design's ordered moves; a one-move cut/move is an L=1 exploit walk. */
export function craftSpec(design: DescentDesign): string {
  if (design.moves.length === 0) {
    throw new RangeError("a design needs at least one move");
  }
  if (design.kind === "cutset") {
    const steps = design.moves.length <= 2 ? 1 : design.moves.length === 3 ? 2 : 4;
    return `cut:${steps}:${design.moves.map((move) => move.slot).join(",")}`;
  }
  const moves = design.moves.map((move) => `${move.slot}:${move.target}`).join(",");
  return `seq:1000:0:${moves}`;
}

/** Fresh 62-bit salt for nonce bytes 16..24. */
export function randomSalt(): bigint {
  const words = crypto.getRandomValues(new Uint32Array(2));
  return ((BigInt(words[0] ?? 0) << 32n) | BigInt(words[1] ?? 0)) & SALT_MASK;
}
