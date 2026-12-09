import { sha256 } from "../mining/hash.ts";

/**
 * Canonical bpp9000 task descriptor as defined by `scorer/docs/INTERFACE.md`
 * and implemented by the scorer's `canonical_task_encoding`.
 *
 * The descriptor hash is SHA-256 over a deterministic MessagePack map with the
 * `task_hash` key omitted. Keys are ordered by their **encoded** bytes, not by
 * the plain key strings: every key is a fixstr, so the leading length byte
 * dominates (an 11-byte key sorts before a 13-byte one). Encoding the keys with
 * the plain `encodeMessagePack` helper would produce a different byte string and
 * therefore a task hash the scorer rejects, so this module owns the exact
 * encoding.
 */
export interface ScorerTaskDescriptor {
  task_id: string;
  epoch: number;
  mining_seed: Uint8Array;
  anchor_tick_digest: Uint8Array;
  shift_limit: number;
  max_mutations: number;
  /** `8760 + shift_limit` trits, each 0..2. */
  targets: Uint8Array;
}

const TASK_ID_MAX_BYTES = 128;

interface Entry {
  key: Uint8Array;
  chunks: Uint8Array[];
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const chunk of chunks) length += chunk.byteLength;
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function encodeString(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  const length = bytes.byteLength;
  if (length < 0x20) {
    const header = new Uint8Array([0xa0 | length]);
    return concat([header, bytes]);
  }
  if (length < 0x100) {
    return concat([new Uint8Array([0xd9, length]), bytes]);
  }
  if (length < 0x10000) {
    return concat([new Uint8Array([0xda, length >> 8, length & 0xff]), bytes]);
  }
  const header = new Uint8Array(5);
  header[0] = 0xdb;
  new DataView(header.buffer).setUint32(1, length);
  return concat([header, bytes]);
}

function encodeUint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("task descriptor integers must be non-negative safe integers");
  }
  if (value <= 0x7f) {
    return new Uint8Array([value]);
  }
  if (value <= 0xff) {
    return new Uint8Array([0xcc, value]);
  }
  if (value <= 0xffff) {
    return new Uint8Array([0xcd, value >> 8, value & 0xff]);
  }
  if (value <= 0xffffffff) {
    const header = new Uint8Array(5);
    header[0] = 0xce;
    new DataView(header.buffer).setUint32(1, value);
    return header;
  }
  const header = new Uint8Array(9);
  header[0] = 0xcf;
  new DataView(header.buffer).setBigUint64(1, BigInt(value));
  return header;
}

function binaryEntry(key: string, value: Uint8Array): Entry {
  let header: Uint8Array;
  const length = value.byteLength;
  if (length < 0x100) {
    header = new Uint8Array([0xc4, length]);
  } else if (length < 0x10000) {
    header = new Uint8Array([0xc5, length >> 8, length & 0xff]);
  } else {
    header = new Uint8Array(5);
    header[0] = 0xc6;
    new DataView(header.buffer).setUint32(1, length);
  }
  return { key: encodeString(key), chunks: [header, value] };
}

function uintEntry(key: string, value: number): Entry {
  return { key: encodeString(key), chunks: [encodeUint(value)] };
}

function stringEntry(key: string, value: string): Entry {
  const bytes = encodeString(value);
  return { key: encodeString(key), chunks: [bytes] };
}

/** Validate the parts of the descriptor the pool is responsible for. */
export function validateScorerTaskDescriptor(task: ScorerTaskDescriptor): void {
  if (
    task.task_id.length === 0 ||
    new TextEncoder().encode(task.task_id).byteLength > TASK_ID_MAX_BYTES
  ) {
    throw new RangeError("task_id must be 1..128 UTF-8 bytes");
  }
  if (!Number.isInteger(task.epoch) || task.epoch < 0 || task.epoch > 0xffffffff) {
    throw new RangeError("epoch must be a uint32");
  }
  if (task.mining_seed.byteLength !== 32) {
    throw new RangeError("mining_seed must be 32 bytes");
  }
  if (task.anchor_tick_digest.byteLength !== 32) {
    throw new RangeError("anchor_tick_digest must be 32 bytes");
  }
  if (task.shift_limit < 0 || task.shift_limit > 168) {
    throw new RangeError("shift_limit must be 0..168");
  }
  if (task.max_mutations < 0 || task.max_mutations > 255) {
    throw new RangeError("max_mutations must be 0..255");
  }
  if (task.targets.byteLength !== 8_760 + task.shift_limit) {
    throw new RangeError("targets must be exactly 8760 + shift_limit bytes");
  }
}

/** Deterministic MessagePack bytes of the task map with `task_hash` omitted. */
export function encodeScorerTaskDescriptor(task: ScorerTaskDescriptor): Uint8Array {
  validateScorerTaskDescriptor(task);
  const entries: Entry[] = [
    uintEntry("epoch", task.epoch),
    binaryEntry("targets", task.targets),
    stringEntry("task_id", task.task_id),
    binaryEntry("mining_seed", task.mining_seed),
    uintEntry("shift_limit", task.shift_limit),
    uintEntry("max_mutations", task.max_mutations),
    binaryEntry("anchor_tick_digest", task.anchor_tick_digest),
  ];
  entries.sort((left, right) => Buffer.compare(Buffer.from(left.key), Buffer.from(right.key)));

  const chunks: Uint8Array[] = [new Uint8Array([0x80 | entries.length])];
  for (const entry of entries) {
    chunks.push(entry.key);
    for (const chunk of entry.chunks) chunks.push(chunk);
  }
  return concat(chunks);
}

/** SHA-256 of the canonical descriptor, the `task_hash` wire field. */
export function canonicalTaskHash(task: ScorerTaskDescriptor): Uint8Array {
  return sha256(encodeScorerTaskDescriptor(task));
}
