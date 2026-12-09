import { ScorerUnavailableError, ShareInvalidError } from "../mining/types.ts";

/**
 * Typed failures for the pool-side scorer adapter.
 *
 * The gateway distinguishes retryable scorer failures (`ScorerUnavailableError`)
 * from a bad share (`ShareInvalidError`). Every adapter failure that is not the
 * miner's fault extends `ScorerUnavailableError` so the share is left
 * unrecorded and can be retried; an invalid nonce is the only share-level
 * rejection. Messages never contain the nonce, public key, ANN bytes, mining
 * seed, or request body.
 */

/** A retryable transport failure: connection refused/reset, DNS, TLS. */
export class ScorerTransportError extends ScorerUnavailableError {
  constructor(message = "scorer transport failed", options?: { cause?: unknown }) {
    super(message);
    this.name = "ScorerTransportError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** The request exceeded the configured scorer timeout. */
export class ScorerTimeoutError extends ScorerTransportError {
  constructor(message = "scorer request timed out") {
    super(message);
    this.name = "ScorerTimeoutError";
  }
}

/** A non-success HTTP response after retries (or a non-retryable status). */
export class ScorerHttpError extends ScorerUnavailableError {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, code?: string) {
    super(code ? `scorer responded ${status} (${code})` : `scorer responded ${status}`);
    this.name = "ScorerHttpError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

/** The response body or envelope violated the `/v1/score` contract. */
export class ScorerProtocolError extends ScorerUnavailableError {
  constructor(message = "scorer response did not match the scoring contract") {
    super(message);
    this.name = "ScorerProtocolError";
  }
}

/**
 * The pool could not build a trustworthy request: a missing/tampered artifact,
 * a task hash or hash-field mismatch, an ANN length mismatch, an invalid parent
 * shift, or a provider configuration the scorer would reject. This is a pool or
 * provider fault, never the miner's; fail closed without recording a verdict.
 */
export class ScorerInputError extends ScorerUnavailableError {
  constructor(message = "scorer request inputs are invalid") {
    super(message);
    this.name = "ScorerInputError";
  }
}

/** The nonce is not canonical for bpp9000; the share is invalid. */
export class ScorerNonceInvalidError extends ShareInvalidError {
  constructor(reason = "nonce is not canonical") {
    super(reason);
    this.name = "ScorerNonceInvalidError";
  }
}
