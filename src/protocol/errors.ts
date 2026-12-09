import { ERROR_CODE_PATTERN } from "./constants.ts";

export type GppErrorCode =
  | "AUTH_REQUIRED"
  | "AUTH_INVALID"
  | "AUTH_EXPIRED"
  | "AUTH_FORBIDDEN"
  | "VERSION_UNSUPPORTED"
  | "CAPABILITY_UNSUPPORTED"
  | "PROTOCOL_VIOLATION"
  | "FRAME_TOO_LARGE"
  | "UNKNOWN_TYPE"
  | "INVALID_PAYLOAD"
  | "RATE_LIMITED"
  | "BACKPRESSURE"
  | "CLOCK_SKEW"
  | "RESUME_UNKNOWN"
  | "SESSION_REPLACED"
  | "SESSION_EXPIRED"
  | "JOB_UNKNOWN"
  | "JOB_STALE"
  | "JOB_EXPIRED"
  | "JOB_CANCELLED"
  | "DEADLINE_PASSED"
  | "NONCE_OUT_OF_RANGE"
  | "SHARE_INVALID"
  | "SHARE_DUPLICATE"
  | "ANCHOR_MISMATCH"
  | "ARTIFACT_MISSING"
  | "ARTIFACT_HASH_MISMATCH"
  | "SCORE_ABOVE_THRESHOLD"
  | "SHIFT_UNAVAILABLE"
  | "SHIFT_ABOVE_LIMIT"
  | "PARENT_RATING_UNAVAILABLE"
  | "PARENT_NOT_BEATEN"
  | "PROVIDER_REJECTED"
  | "PROVIDER_STALE"
  | "PROVIDER_UNCOMMITTED"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_DEGRADED"
  | "PROVIDER_TIMEOUT"
  | "SCORER_UNAVAILABLE"
  | "SERVER_OVERLOADED"
  | "SERVER_DRAINING"
  | "HEARTBEAT_TIMEOUT"
  | "INTERNAL";

interface ErrorMeta {
  retryable: boolean;
  /** Paired WebSocket close code; absent means the error is non-fatal. */
  closeCode?: number;
}

/** Default retryability and close pairing from spec/05-errors.md §2. */
export const ERROR_META: Readonly<Record<GppErrorCode, ErrorMeta>> = {
  AUTH_REQUIRED: { retryable: false, closeCode: 4000 },
  AUTH_INVALID: { retryable: false, closeCode: 4001 },
  AUTH_EXPIRED: { retryable: false, closeCode: 4002 },
  AUTH_FORBIDDEN: { retryable: false, closeCode: 4001 },
  VERSION_UNSUPPORTED: { retryable: false, closeCode: 4003 },
  CAPABILITY_UNSUPPORTED: { retryable: false },
  PROTOCOL_VIOLATION: { retryable: false, closeCode: 4004 },
  FRAME_TOO_LARGE: { retryable: false, closeCode: 1009 },
  UNKNOWN_TYPE: { retryable: false },
  INVALID_PAYLOAD: { retryable: false },
  RATE_LIMITED: { retryable: true, closeCode: 4005 },
  BACKPRESSURE: { retryable: true },
  CLOCK_SKEW: { retryable: false },
  RESUME_UNKNOWN: { retryable: true, closeCode: 4008 },
  SESSION_REPLACED: { retryable: false, closeCode: 4007 },
  SESSION_EXPIRED: { retryable: true, closeCode: 4012 },
  JOB_UNKNOWN: { retryable: false },
  JOB_STALE: { retryable: false },
  JOB_EXPIRED: { retryable: false },
  JOB_CANCELLED: { retryable: false },
  DEADLINE_PASSED: { retryable: false },
  NONCE_OUT_OF_RANGE: { retryable: false },
  SHARE_INVALID: { retryable: false },
  SHARE_DUPLICATE: { retryable: false },
  ANCHOR_MISMATCH: { retryable: false },
  ARTIFACT_MISSING: { retryable: false },
  ARTIFACT_HASH_MISMATCH: { retryable: false },
  SCORE_ABOVE_THRESHOLD: { retryable: false },
  SHIFT_UNAVAILABLE: { retryable: false },
  SHIFT_ABOVE_LIMIT: { retryable: false },
  PARENT_RATING_UNAVAILABLE: { retryable: false },
  PARENT_NOT_BEATEN: { retryable: false },
  PROVIDER_REJECTED: { retryable: false },
  PROVIDER_STALE: { retryable: false },
  PROVIDER_UNCOMMITTED: { retryable: false },
  PROVIDER_UNAVAILABLE: { retryable: true },
  PROVIDER_DEGRADED: { retryable: true },
  PROVIDER_TIMEOUT: { retryable: true },
  SCORER_UNAVAILABLE: { retryable: true },
  SERVER_OVERLOADED: { retryable: true, closeCode: 4011 },
  SERVER_DRAINING: { retryable: true, closeCode: 4009 },
  HEARTBEAT_TIMEOUT: { retryable: true, closeCode: 4006 },
  INTERNAL: { retryable: true },
};

export type ErrorDetails = Readonly<Record<string, string | number | boolean>>;

export interface GppErrorOptions {
  ref?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  details?: ErrorDetails;
  /** Overrides the registry's close pairing. Use `false` to keep the session open. */
  closeCode?: number | false;
  cause?: unknown;
}

/** A typed protocol error. `name` is stable and never used for branching. */
export class GppError extends Error {
  readonly code: GppErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly details: ErrorDetails | undefined;
  readonly closeCode: number | undefined;
  readonly ref: string | undefined;

  constructor(code: GppErrorCode, message: string, options: GppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GppError";
    this.code = code;
    const meta = ERROR_META[code];
    this.retryable = options.retryable ?? meta.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.details = options.details;
    this.ref = options.ref;
    this.closeCode =
      options.closeCode === false ? undefined : (options.closeCode ?? meta.closeCode);
  }
}

export function isGppError(value: unknown): value is GppError {
  return value instanceof GppError;
}

export function isErrorCode(value: string): value is GppErrorCode {
  return ERROR_CODE_PATTERN.test(value) && Object.hasOwn(ERROR_META, value);
}

export function errorMessageFor(error: GppError): string {
  const message = error.message.trim();
  return message.length > 0 ? message.slice(0, 512) : error.code;
}
