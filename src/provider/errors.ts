import { z } from "zod";

/** RFC 9457 problem details, as the provider returns them. */
export const providerProblemSchema = z.object({
  type: z.string().optional(),
  title: z.string().optional(),
  status: z.number().int().optional(),
  detail: z.string().optional(),
  instance: z.string().optional(),
  errors: z
    .array(
      z.object({
        location: z.string().optional(),
        message: z.string().optional(),
        value: z.unknown().optional(),
      }),
    )
    .nullable()
    .optional(),
});

export type ProviderProblem = z.infer<typeof providerProblemSchema>;

export type ProviderErrorCode =
  | "unavailable"
  | "rate_limited"
  | "auth"
  | "not_found"
  | "conflict"
  | "validation"
  | "protocol"
  | "operation_not_allowed"
  | "configuration";

export interface ProviderErrorDetails {
  status?: number;
  problem?: ProviderProblem;
  retryAfterMs?: number;
  requestId?: string | null;
  cause?: unknown;
}

const MAX_DETAIL_LENGTH = 1_000;

export function truncateDetail(value: string): string {
  return value.length <= MAX_DETAIL_LENGTH ? value : `${value.slice(0, MAX_DETAIL_LENGTH)}…`;
}

/** Removes the credential from anything that may reach a log or an error body. */
export function redactToken(value: string, token: string): string {
  return token.length > 0 ? value.split(token).join("[redacted]") : value;
}

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number | undefined;
  readonly problem: ProviderProblem | undefined;
  readonly retryAfterMs: number | undefined;
  readonly requestId: string | null;

  constructor(message: string, code: ProviderErrorCode, details: ProviderErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "ProviderError";
    this.code = code;
    this.status = details.status;
    this.problem = details.problem;
    this.retryAfterMs = details.retryAfterMs;
    this.requestId = details.requestId ?? null;
  }
}

export class ProviderUnavailable extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "unavailable", details);
    this.name = "ProviderUnavailable";
  }
}

export class ProviderRateLimited extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "rate_limited", details);
    this.name = "ProviderRateLimited";
  }
}

export class ProviderAuthError extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "auth", details);
    this.name = "ProviderAuthError";
  }
}

export class ProviderNotFound extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "not_found", details);
    this.name = "ProviderNotFound";
  }
}

export class ProviderConflict extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "conflict", details);
    this.name = "ProviderConflict";
  }
}

export class ProviderValidation extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "validation", details);
    this.name = "ProviderValidation";
  }
}

export class ProviderProtocol extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "protocol", details);
    this.name = "ProviderProtocol";
  }
}

export class ProviderOperationNotAllowed extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "operation_not_allowed", details);
    this.name = "ProviderOperationNotAllowed";
  }
}

export class ProviderConfigurationError extends ProviderError {
  constructor(message: string, details?: ProviderErrorDetails) {
    super(message, "configuration", details);
    this.name = "ProviderConfigurationError";
  }
}

export function isProviderError(error: unknown): error is ProviderError {
  return error instanceof ProviderError;
}

export function isRetryableProviderError(error: ProviderError): boolean {
  return error.code === "unavailable" || error.code === "rate_limited";
}

export function isTerminalProviderError(error: ProviderError): boolean {
  return !isRetryableProviderError(error);
}

export interface HeaderReader {
  get(name: string): string | null;
}

/** Parses both `Retry-After` forms: delay-seconds and an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1_000)) : undefined;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) {
    return undefined;
  }
  return Math.max(0, at - now);
}

function sanitizeValue(value: unknown, token: string, depth = 0): unknown {
  if (typeof value === "string") {
    return redactToken(truncateDetail(value), token);
  }
  if (depth >= 5) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeValue(entry, token, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      sanitized[redactToken(key, token)] = sanitizeValue(entry, token, depth + 1);
    }
    return sanitized;
  }
  return value;
}

function sanitizeProblem(problem: ProviderProblem, token: string): ProviderProblem {
  const sanitized: ProviderProblem = {};
  if (problem.type !== undefined) sanitized.type = redactToken(truncateDetail(problem.type), token);
  if (problem.title !== undefined) {
    sanitized.title = redactToken(truncateDetail(problem.title), token);
  }
  if (problem.status !== undefined) sanitized.status = problem.status;
  if (problem.detail !== undefined) {
    sanitized.detail = redactToken(truncateDetail(problem.detail), token);
  }
  if (problem.instance !== undefined) {
    sanitized.instance = redactToken(truncateDetail(problem.instance), token);
  }
  if (problem.errors !== undefined) {
    sanitized.errors = problem.errors?.map((entry) => ({
      ...(entry.location !== undefined
        ? { location: redactToken(truncateDetail(entry.location), token) }
        : {}),
      ...(entry.message !== undefined
        ? { message: redactToken(truncateDetail(entry.message), token) }
        : {}),
      ...(entry.value !== undefined ? { value: sanitizeValue(entry.value, token) } : {}),
    }));
  }
  return sanitized;
}

/**
 * Parses a provider problem body. Malformed bodies are ignored: the HTTP status
 * remains authoritative and no unvalidated body is attached to the error.
 */
export function parseProviderProblem(body: string, token: string): ProviderProblem | undefined {
  if (body.trim().length === 0) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  const parsed = providerProblemSchema.safeParse(value);
  return parsed.success ? sanitizeProblem(parsed.data, token) : undefined;
}

function errorMessage(
  operation: string,
  status: number,
  problem: ProviderProblem | undefined,
): string {
  const summary = [problem?.title, problem?.detail]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join(": ");
  return `Provider ${operation} failed with HTTP ${status}${summary.length > 0 ? `: ${summary}` : ""}`;
}

/** Maps a non-2xx HTTP response to one of the typed provider errors. */
export function providerHttpError(
  status: number,
  operation: string,
  headers: HeaderReader,
  body: string,
  token: string,
  now = Date.now(),
): ProviderError {
  const problem = parseProviderProblem(body, token);
  const retryAfterMs =
    status === 429 || status === 503 ? parseRetryAfter(headers.get("Retry-After"), now) : undefined;
  const details: ProviderErrorDetails = {
    status,
    requestId: headers.get("X-Request-Id"),
  };
  if (retryAfterMs !== undefined) details.retryAfterMs = retryAfterMs;
  if (problem !== undefined) details.problem = problem;
  const message = redactToken(errorMessage(operation, status, problem), token);

  if (status === 401 || status === 403) {
    return new ProviderAuthError(message, details);
  }
  if (status === 404) {
    return new ProviderNotFound(message, details);
  }
  if (status === 409) {
    return new ProviderConflict(message, details);
  }
  if (status === 429) {
    return new ProviderRateLimited(message, details);
  }
  if (
    status === 408 ||
    status === 425 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return new ProviderUnavailable(message, details);
  }
  if (status === 400 || status === 422 || (status >= 400 && status < 500)) {
    return new ProviderValidation(message, details);
  }
  if (status >= 500) {
    return new ProviderUnavailable(message, details);
  }
  return new ProviderProtocol(message, details);
}
