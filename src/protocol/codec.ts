import {
  GPP_ENVELOPE_VERSION,
  MAX_FRAME_BYTES,
  MESSAGE_TYPE_LIMITS,
  MESSAGE_TYPE_SET,
  type MessageType,
  ULID_PATTERN,
} from "./constants.ts";
import { GppError } from "./errors.ts";
import { decodeMessagePack, encodeMessagePack, FrameProfileError } from "./framing.ts";
import { type PayloadByType, PayloadValidationError, parsePayload } from "./messages.ts";

export type Envelope = {
  [K in MessageType]: {
    v: 1;
    type: K;
    id: string;
    ts: number;
    payload: PayloadByType[K];
  };
}[MessageType];

export interface DecodedMessage {
  envelope: Envelope;
  size: number;
}

interface EnvelopeHeader {
  id: string;
  type: MessageType;
  ts: number;
  payload: unknown;
}

function protocolViolation(message: string): GppError {
  return new GppError("PROTOCOL_VIOLATION", message);
}

function readEnvelopeHeader(value: unknown): EnvelopeHeader {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw protocolViolation("the envelope root must be a map");
  }

  if (!("v" in value) || typeof value.v !== "number" || !Number.isInteger(value.v)) {
    throw protocolViolation("envelope.v must be an integer");
  }
  if (value.v !== GPP_ENVELOPE_VERSION) {
    throw new GppError("VERSION_UNSUPPORTED", `envelope.v ${String(value.v)} is not supported`);
  }

  if (!("id" in value) || typeof value.id !== "string" || !ULID_PATTERN.test(value.id)) {
    throw protocolViolation("envelope.id must be a canonical ULID");
  }

  if (!("type" in value) || typeof value.type !== "string") {
    throw protocolViolation("envelope.type must be a string");
  }
  if (MESSAGE_TYPE_SET[value.type] !== true) {
    throw new GppError("UNKNOWN_TYPE", `unknown message type ${JSON.stringify(value.type)}`, {
      ref: value.id,
      closeCode: false,
    });
  }
  const type = value.type as MessageType;

  if (
    !("ts" in value) ||
    typeof value.ts !== "number" ||
    !Number.isInteger(value.ts) ||
    value.ts < 0
  ) {
    throw protocolViolation("envelope.ts must be a non-negative integer");
  }

  if (
    !("payload" in value) ||
    value.payload === null ||
    typeof value.payload !== "object" ||
    Array.isArray(value.payload)
  ) {
    throw protocolViolation("envelope.payload must be a map");
  }

  return { id: value.id, type, ts: value.ts, payload: value.payload };
}

/** Decodes and fully validates exactly one GPP/1 envelope. */
export function decodeMessage(input: Uint8Array): DecodedMessage {
  if (input.byteLength > MAX_FRAME_BYTES) {
    throw new GppError("FRAME_TOO_LARGE", `frame exceeds the ${MAX_FRAME_BYTES}-byte limit`);
  }

  let value: unknown;
  try {
    value = decodeMessagePack(input);
  } catch (error) {
    if (error instanceof FrameProfileError) {
      throw protocolViolation(error.message);
    }
    throw error;
  }

  const header = readEnvelopeHeader(value);
  const limit = MESSAGE_TYPE_LIMITS[header.type];
  if (input.byteLength > limit) {
    throw new GppError("FRAME_TOO_LARGE", `${header.type} frames may not exceed ${limit} bytes`);
  }

  let payload: PayloadByType[MessageType];
  try {
    payload = parsePayload(header.type, header.payload);
  } catch (error) {
    if (error instanceof PayloadValidationError) {
      throw new GppError("INVALID_PAYLOAD", `${header.type}.${error.message}`, {
        ref: header.id,
        closeCode: false,
      });
    }
    if (error instanceof GppError) {
      throw error.ref === undefined
        ? new GppError(error.code, error.message, {
            ref: header.id,
            retryable: error.retryable,
            closeCode: false,
            ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
            ...(error.details === undefined ? {} : { details: error.details }),
          })
        : error;
    }
    throw error;
  }

  const envelope = {
    v: GPP_ENVELOPE_VERSION,
    type: header.type,
    id: header.id,
    ts: header.ts,
    payload,
  } as Envelope;

  return { envelope, size: input.byteLength };
}

/** Validates and encodes an outbound envelope in canonical form. */
export function encodeMessage(envelope: Envelope): Uint8Array {
  if (!ULID_PATTERN.test(envelope.id)) {
    throw new GppError("INTERNAL", "outbound envelope id is not a ULID");
  }
  if (!Number.isInteger(envelope.ts) || envelope.ts < 0) {
    throw new GppError("INTERNAL", "outbound envelope ts must be a non-negative integer");
  }

  let payload: PayloadByType[MessageType];
  try {
    payload = parsePayload(envelope.type, envelope.payload);
  } catch (error) {
    if (error instanceof PayloadValidationError) {
      throw new GppError("INTERNAL", `outbound ${envelope.type} is invalid: ${error.message}`);
    }
    throw error;
  }

  const message = {
    v: GPP_ENVELOPE_VERSION,
    type: envelope.type,
    id: envelope.id,
    ts: envelope.ts,
    payload,
  };

  const bytes = encodeMessagePack(message);
  const limit = MESSAGE_TYPE_LIMITS[envelope.type];
  if (bytes.byteLength > limit) {
    throw new GppError("INTERNAL", `outbound ${envelope.type} exceeds its ${limit}-byte limit`);
  }
  return bytes;
}

/** Converts a decoded MessagePack value to the JSON projection used by fixtures. */
export function toJsonProjection(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
  }
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((entry) => toJsonProjection(entry));
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = toJsonProjection(entry);
    }
    return result;
  }
  return value;
}
