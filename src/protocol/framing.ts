import { Unpackr } from "msgpackr";

/**
 * Strict GPP/1 MessagePack profile validation.
 *
 * msgpackr is permissive: it accepts floats, extension values, duplicate map
 * keys and trailing bytes. The pool must reject those before any value reaches
 * the envelope layer, so every frame is walked with this bounded reader first.
 * msgpackr then decodes the already-validated bytes.
 */
export class FrameProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrameProfileError";
  }
}

const MAX_DEPTH = 8;
const MAX_MAP_ENTRIES = 64;
const MAX_ARRAY_ENTRIES = 4_096;
const utf8 = new TextDecoder("utf-8", { fatal: true });

class ProfileReader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  readDocument(): void {
    this.readValue(1);
    if (this.offset !== this.bytes.byteLength) {
      throw new FrameProfileError("trailing bytes after the MessagePack envelope");
    }
  }

  private require(count: number): void {
    if (count < 0 || this.offset + count > this.bytes.byteLength) {
      throw new FrameProfileError("truncated MessagePack value");
    }
  }

  private readUnsigned(width: number): number {
    this.require(width);
    let value = 0;
    for (let index = 0; index < width; index += 1) {
      value = value * 256 + (this.bytes[this.offset + index] ?? 0);
    }
    this.offset += width;
    return value;
  }

  private readValue(depth: number): void {
    this.require(1);
    const code = this.bytes[this.offset] ?? 0;
    this.offset += 1;

    if (code <= 0x7f || code >= 0xe0) return; // fixint
    if (code >= 0x80 && code <= 0x8f) {
      this.readMap(code & 0x0f, depth);
      return;
    }
    if (code >= 0x90 && code <= 0x9f) {
      this.readArray(code & 0x0f, depth);
      return;
    }
    if (code >= 0xa0 && code <= 0xbf) {
      this.readString(code & 0x1f);
      return;
    }

    switch (code) {
      case 0xc0: // nil
      case 0xc2: // false
      case 0xc3: // true
        return;
      case 0xc4: // bin8
        this.readBinary(this.readUint8());
        return;
      case 0xc5: // bin16
        this.readBinary(this.readUint16());
        return;
      case 0xc6: // bin32
        this.readBinary(this.readUint32());
        return;
      case 0xcc: // uint8
      case 0xd0: // int8
        this.require(1);
        this.offset += 1;
        return;
      case 0xcd: // uint16
      case 0xd1: // int16
        this.require(2);
        this.offset += 2;
        return;
      case 0xce: // uint32
      case 0xd2: // int32
        this.require(4);
        this.offset += 4;
        return;
      case 0xcf: // uint64
      case 0xd3: // int64
        this.require(8);
        this.offset += 8;
        return;
      case 0xd9: // str8
        this.readString(this.readUint8());
        return;
      case 0xda: // str16
        this.readString(this.readUint16());
        return;
      case 0xdb: // str32
        this.readString(this.readUint32());
        return;
      case 0xdc: // array16
        this.readArray(this.readUint16(), depth);
        return;
      case 0xdd: // array32
        this.readArray(this.readUint32(), depth);
        return;
      case 0xde: // map16
        this.readMap(this.readUint16(), depth);
        return;
      case 0xdf: // map32
        this.readMap(this.readUint32(), depth);
        return;
      case 0xca: // float32
      case 0xcb: // float64
        throw new FrameProfileError("floating point values are forbidden");
      case 0xc7: // ext8
      case 0xc8: // ext16
      case 0xc9: // ext32
      case 0xd4: // fixext1
      case 0xd5: // fixext2
      case 0xd6: // fixext4
      case 0xd7: // fixext8
      case 0xd8: // fixext16
        throw new FrameProfileError("MessagePack extension values are forbidden");
      case 0xc1:
        throw new FrameProfileError("0xc1 is not a valid MessagePack type");
      default:
        throw new FrameProfileError(`unsupported MessagePack type 0x${code.toString(16)}`);
    }
  }

  private readUint8(): number {
    this.require(1);
    const value = this.bytes[this.offset] ?? 0;
    this.offset += 1;
    return value;
  }

  private readUint16(): number {
    return this.readUnsigned(2);
  }

  private readUint32(): number {
    return this.readUnsigned(4);
  }

  private readBinary(length: number): void {
    this.require(length);
    this.offset += length;
  }

  private readString(length: number): string {
    this.require(length);
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    try {
      return utf8.decode(slice);
    } catch {
      throw new FrameProfileError("strings must be valid UTF-8");
    }
  }

  private readMap(entries: number, depth: number): void {
    if (depth > MAX_DEPTH) {
      throw new FrameProfileError(`maximum nesting depth ${MAX_DEPTH} exceeded`);
    }
    if (entries > MAX_MAP_ENTRIES) {
      throw new FrameProfileError(`maps may not exceed ${MAX_MAP_ENTRIES} entries`);
    }
    const keys = new Set<string>();
    for (let index = 0; index < entries; index += 1) {
      this.require(1);
      const code = this.bytes[this.offset] ?? 0;
      if (!(code >= 0xa0 && code <= 0xbf) && code !== 0xd9 && code !== 0xda && code !== 0xdb) {
        throw new FrameProfileError("map keys must be strings");
      }
      this.offset += 1;
      let key: string;
      if (code <= 0xbf) {
        key = this.readString(code & 0x1f);
      } else if (code === 0xd9) {
        key = this.readString(this.readUint8());
      } else if (code === 0xda) {
        key = this.readString(this.readUint16());
      } else {
        key = this.readString(this.readUint32());
      }
      if (keys.has(key)) {
        throw new FrameProfileError(`duplicate map key ${JSON.stringify(key)}`);
      }
      keys.add(key);
      this.readValue(depth + 1);
    }
  }

  private readArray(entries: number, depth: number): void {
    if (depth > MAX_DEPTH) {
      throw new FrameProfileError(`maximum nesting depth ${MAX_DEPTH} exceeded`);
    }
    if (entries > MAX_ARRAY_ENTRIES) {
      throw new FrameProfileError(`arrays may not exceed ${MAX_ARRAY_ENTRIES} entries`);
    }
    for (let index = 0; index < entries; index += 1) {
      this.readValue(depth + 1);
    }
  }
}

export function validateMessagePackProfile(bytes: Uint8Array): void {
  new ProfileReader(bytes).readDocument();
}

// msgpackr's public type omits the runtime "auto" mode, which decodes safe
// 64-bit integers as numbers and larger values as BigInt.
const DECODER_OPTIONS = {
  useRecords: false,
  moreTypes: false,
  structuredClone: false,
  int64AsType: "auto",
} as const;
const decoder = new Unpackr(DECODER_OPTIONS as unknown as ConstructorParameters<typeof Unpackr>[0]);

/** Validates the restricted profile, then decodes one MessagePack document. */
export function decodeMessagePack(bytes: Uint8Array): unknown {
  validateMessagePackProfile(bytes);
  try {
    return decoder.unpack(bytes);
  } catch (error) {
    throw new FrameProfileError(
      error instanceof Error ? error.message : "invalid MessagePack document",
    );
  }
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

const utf8Encoder = new TextEncoder();

class CanonicalWriter {
  private readonly chunks: Uint8Array[] = [];

  push(bytes: Uint8Array): void {
    this.chunks.push(bytes);
  }

  finish(): Uint8Array {
    let length = 0;
    for (const chunk of this.chunks) length += chunk.byteLength;
    const output = new Uint8Array(length);
    let offset = 0;
    for (const chunk of this.chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  }
}

function writeUint64(writer: CanonicalWriter, value: bigint): void {
  const bytes = new Uint8Array(8);
  let remaining = value;
  for (let index = 7; index >= 0; index -= 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  writer.push(bytes);
}

function writeInt64(writer: CanonicalWriter, value: bigint): void {
  const bytes = new Uint8Array(8);
  let remaining = value < 0n ? value + (1n << 64n) : value;
  for (let index = 7; index >= 0; index -= 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  writer.push(bytes);
}

function writeString(writer: CanonicalWriter, value: string): void {
  const bytes = utf8Encoder.encode(value);
  const length = bytes.byteLength;
  if (length < 0x20) {
    writer.push(new Uint8Array([0xa0 | length]));
  } else if (length < 0x100) {
    writer.push(new Uint8Array([0xd9, length]));
  } else if (length < 0x10000) {
    const header = new Uint8Array([0xda, 0, 0]);
    header[1] = length >> 8;
    header[2] = length & 0xff;
    writer.push(header);
  } else {
    const header = new Uint8Array(5);
    header[0] = 0xdb;
    new DataView(header.buffer).setUint32(1, length);
    writer.push(header);
  }
  writer.push(bytes);
}

function writeBinary(writer: CanonicalWriter, bytes: Uint8Array): void {
  const length = bytes.byteLength;
  if (length < 0x100) {
    writer.push(new Uint8Array([0xc4, length]));
  } else if (length < 0x10000) {
    const header = new Uint8Array([0xc5, 0, 0]);
    header[1] = length >> 8;
    header[2] = length & 0xff;
    writer.push(header);
  } else {
    const header = new Uint8Array(5);
    header[0] = 0xc6;
    new DataView(header.buffer).setUint32(1, length);
    writer.push(header);
  }
  writer.push(bytes);
}

function writeNumber(writer: CanonicalWriter, value: number): void {
  if (!Number.isSafeInteger(value)) {
    throw new FrameProfileError("canonical encoding requires safe integer numbers");
  }
  if (value >= 0) {
    if (value <= 0x7f) {
      writer.push(new Uint8Array([value]));
    } else if (value <= 0xff) {
      writer.push(new Uint8Array([0xcc, value]));
    } else if (value <= 0xffff) {
      writer.push(new Uint8Array([0xcd, value >> 8, value & 0xff]));
    } else if (value <= 0xffffffff) {
      const header = new Uint8Array(5);
      header[0] = 0xce;
      new DataView(header.buffer).setUint32(1, value);
      writer.push(header);
    } else {
      writer.push(new Uint8Array([0xcf]));
      writeUint64(writer, BigInt(value));
    }
    return;
  }

  if (value >= -0x20) {
    writer.push(new Uint8Array([0x100 + value]));
  } else if (value >= -0x80) {
    writer.push(new Uint8Array([0xd0, value + 0x100]));
  } else if (value >= -0x8000) {
    const header = new Uint8Array(3);
    header[0] = 0xd1;
    new DataView(header.buffer).setInt16(1, value);
    writer.push(header);
  } else if (value >= -0x80000000) {
    const header = new Uint8Array(5);
    header[0] = 0xd2;
    new DataView(header.buffer).setInt32(1, value);
    writer.push(header);
  } else {
    writer.push(new Uint8Array([0xd3]));
    writeInt64(writer, BigInt(value));
  }
}

function writeBigInt(writer: CanonicalWriter, value: bigint): void {
  if (value >= 0n && value < 1n << 64n) {
    writer.push(new Uint8Array([0xcf]));
    writeUint64(writer, value);
    return;
  }
  if (value < 0n && value >= -(1n << 63n)) {
    writer.push(new Uint8Array([0xd3]));
    writeInt64(writer, value);
    return;
  }
  throw new FrameProfileError("integer does not fit uint64/int64");
}

function writeArrayHeader(writer: CanonicalWriter, length: number): void {
  if (length < 0x10) {
    writer.push(new Uint8Array([0x90 | length]));
  } else if (length < 0x10000) {
    writer.push(new Uint8Array([0xdc, length >> 8, length & 0xff]));
  } else {
    const header = new Uint8Array(5);
    header[0] = 0xdd;
    new DataView(header.buffer).setUint32(1, length);
    writer.push(header);
  }
}

function writeMapHeader(writer: CanonicalWriter, length: number): void {
  if (length < 0x10) {
    writer.push(new Uint8Array([0x80 | length]));
  } else if (length < 0x10000) {
    writer.push(new Uint8Array([0xde, length >> 8, length & 0xff]));
  } else {
    const header = new Uint8Array(5);
    header[0] = 0xdf;
    new DataView(header.buffer).setUint32(1, length);
    writer.push(header);
  }
}

function writeValue(writer: CanonicalWriter, value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new FrameProfileError(`maximum nesting depth ${MAX_DEPTH} exceeded`);
  }
  if (value === null) {
    writer.push(new Uint8Array([0xc0]));
    return;
  }
  if (value === undefined) {
    throw new FrameProfileError("undefined is not a protocol value");
  }
  if (typeof value === "boolean") {
    writer.push(new Uint8Array([value ? 0xc3 : 0xc2]));
    return;
  }
  if (typeof value === "bigint") {
    writeBigInt(writer, value);
    return;
  }
  if (typeof value === "number") {
    writeNumber(writer, value);
    return;
  }
  if (typeof value === "string") {
    writeString(writer, value);
    return;
  }
  if (value instanceof Uint8Array) {
    writeBinary(writer, value);
    return;
  }
  if (Array.isArray(value)) {
    writeArrayHeader(writer, value.length);
    for (const entry of value) writeValue(writer, entry, depth + 1);
    return;
  }
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const keys = Object.keys(source).sort(compareUtf8);
    writeMapHeader(writer, keys.length);
    for (const key of keys) {
      writeString(writer, key);
      writeValue(writer, source[key], depth + 1);
    }
    return;
  }
  throw new FrameProfileError(`cannot encode ${typeof value} as MessagePack`);
}

/**
 * Encodes a value in the canonical GPP/1 MessagePack form: map keys sorted
 * bytewise by UTF-8, shortest widths, binary as `bin`, and no floats or ext.
 */
export function encodeMessagePack(value: unknown): Uint8Array {
  const writer = new CanonicalWriter();
  writeValue(writer, value, 1);
  return writer.finish();
}
