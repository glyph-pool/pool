/**
 * Typed failures for the read-only Glyph network client.
 *
 * Glyph is informational: none of these errors may block mining, scoring,
 * ledger postings or payouts. Messages never contain the upstream URL, tokens
 * or a response body, so an error can be logged without leaking provider or
 * user data.
 */
export type GlyphErrorCode =
  | "glyph_configuration"
  | "glyph_transport"
  | "glyph_timeout"
  | "glyph_unavailable"
  | "glyph_rate_limited"
  | "glyph_request"
  | "glyph_not_found"
  | "glyph_protocol"
  | "glyph_circuit_open";

export class GlyphError extends Error {
  readonly code: GlyphErrorCode;

  constructor(code: GlyphErrorCode, message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "GlyphError";
    this.code = code;
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/** The client was constructed with an unusable base URL or option. */
export class GlyphConfigurationError extends GlyphError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("glyph_configuration", message, options);
    this.name = "GlyphConfigurationError";
  }
}

/** DNS, TLS, connection reset or another non-abort transport failure. */
export class GlyphTransportError extends GlyphError {
  constructor(message = "Glyph API transport failed", options?: { cause?: unknown }) {
    super("glyph_transport", message, options);
    this.name = "GlyphTransportError";
  }
}

/** The per-request wall-clock limit elapsed. The request may still be retried. */
export class GlyphTimeoutError extends GlyphError {
  constructor(message = "Glyph API request timed out") {
    super("glyph_timeout", message);
    this.name = "GlyphTimeoutError";
  }
}

/** A 5xx response, or another upstream availability failure. */
export class GlyphUnavailableError extends GlyphError {
  readonly status: number | null;

  constructor(message: string, options?: { status?: number; cause?: unknown }) {
    super("glyph_unavailable", message, options);
    this.name = "GlyphUnavailableError";
    this.status = options?.status ?? null;
  }
}

/** The circuit breaker is refusing requests while upstream is failing. */
export class GlyphCircuitOpenError extends GlyphError {
  readonly status = null;
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("glyph_circuit_open", "Glyph API circuit is open; upstream is failing");
    this.name = "GlyphCircuitOpenError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class GlyphRateLimitError extends GlyphError {
  readonly status = 429;
  readonly retryAfterMs: number | null;

  constructor(retryAfterMs: number | null) {
    super("glyph_rate_limited", "Glyph API rate limit exceeded");
    this.name = "GlyphRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

/** A non-retryable 4xx response other than 404. */
export class GlyphRequestError extends GlyphError {
  readonly status: number;

  constructor(status: number) {
    super("glyph_request", `Glyph API rejected the request with status ${status}`);
    this.name = "GlyphRequestError";
    this.status = status;
  }
}

/** The addressed resource does not exist upstream; cached briefly as negative. */
export class GlyphNotFoundError extends GlyphError {
  readonly status = 404;

  constructor() {
    super("glyph_not_found", "Glyph API resource was not found");
    this.name = "GlyphNotFoundError";
  }
}

/** The response body was not JSON or did not match the boundary schema. */
export class GlyphProtocolError extends GlyphError {
  constructor(message = "Glyph API response did not match the contract") {
    super("glyph_protocol", message);
    this.name = "GlyphProtocolError";
  }
}

export function isGlyphError(error: unknown): error is GlyphError {
  return error instanceof GlyphError;
}

/**
 * Retryable failures are transient transport/timeout/5xx/429/breaker
 * conditions. A schema mismatch, a 4xx or a missing resource is terminal.
 */
export function isRetryableGlyphError(error: GlyphError): boolean {
  return (
    error instanceof GlyphTransportError ||
    error instanceof GlyphTimeoutError ||
    error instanceof GlyphUnavailableError ||
    error instanceof GlyphCircuitOpenError ||
    error instanceof GlyphRateLimitError
  );
}
