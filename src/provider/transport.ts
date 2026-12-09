import type { ZodType } from "zod";
import {
  isProviderError,
  isRetryableProviderError,
  ProviderConfigurationError,
  type ProviderError,
  ProviderProtocol,
  ProviderUnavailable,
  providerHttpError,
} from "./errors.ts";
import {
  abortReason,
  backoffDelay,
  type FetchLike,
  isAbortError,
  parseHeaderInteger,
  readBoundedText,
  readErrorText,
  requestAbort,
  type Sleep,
} from "./http.ts";

export interface TransportConfig {
  baseUrl: string;
  token: string;
  fetch: FetchLike;
  timeoutMs: number;
  maxAttempts: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  maxJsonBytes: number;
  random: () => number;
  sleep: Sleep;
  now: () => number;
}

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestMetadata {
  status: number;
  etag: string | null;
  tick: number | null;
  requestId: string | null;
}

export type ConditionalResponse<T> =
  | ({ notModified: false; data: T } & RequestMetadata)
  | ({ notModified: true } & RequestMetadata);

export interface JsonRequestOptions<T> {
  operation: string;
  path: string;
  schema: ZodType<T>;
  method?: "GET" | "POST" | "PUT";
  query?: Record<string, QueryValue>;
  body?: unknown;
  etag?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  requestId?: string;
}

export interface VoidRequestOptions {
  operation: string;
  path: string;
  method?: "GET" | "POST" | "PUT";
  query?: Record<string, QueryValue>;
  body?: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  requestId?: string;
}

export interface EventStreamOptions {
  operation: string;
  path: string;
  lastEventId?: string;
  signal?: AbortSignal;
  requestId?: string;
}

export interface EventStreamConnection {
  response: Response;
  dispose(): void;
}

function normalizeBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (error) {
    throw new ProviderConfigurationError("Provider base URL is not a valid URL", { cause: error });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProviderConfigurationError("Provider base URL must use http or https");
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

export class ProviderTransport {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #maxAttempts: number;
  readonly #retryBaseDelayMs: number;
  readonly #retryMaxDelayMs: number;
  readonly #maxJsonBytes: number;
  readonly #random: () => number;
  readonly #sleep: Sleep;
  readonly #now: () => number;

  constructor(config: TransportConfig) {
    if (config.token.trim().length === 0 || /[\r\n]/.test(config.token)) {
      throw new ProviderConfigurationError("Provider API token must be a non-empty header value");
    }
    if (!(config.timeoutMs > 0)) {
      throw new ProviderConfigurationError("Provider request timeout must be positive");
    }
    if (!(config.maxAttempts >= 1)) {
      throw new ProviderConfigurationError("Provider max attempts must be at least 1");
    }
    if (config.retryBaseDelayMs < 0 || config.retryMaxDelayMs < 0) {
      throw new ProviderConfigurationError("Provider retry delays must not be negative");
    }
    if (!(config.maxJsonBytes > 0)) {
      throw new ProviderConfigurationError("Provider response size limit must be positive");
    }
    this.#baseUrl = normalizeBaseUrl(config.baseUrl);
    this.#token = config.token;
    this.#fetch = config.fetch;
    this.#timeoutMs = config.timeoutMs;
    this.#maxAttempts = config.maxAttempts;
    this.#retryBaseDelayMs = config.retryBaseDelayMs;
    this.#retryMaxDelayMs = config.retryMaxDelayMs;
    this.#maxJsonBytes = config.maxJsonBytes;
    this.#random = config.random;
    this.#sleep = config.sleep;
    this.#now = config.now;
  }

  #url(path: string, query?: Record<string, QueryValue>): string {
    const suffix = path.startsWith("/") ? path : `/${path}`;
    const url = new URL(`${this.#baseUrl}${suffix}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  #headers(options: {
    accept: string;
    body?: unknown;
    etag?: string;
    idempotencyKey?: string;
    requestId?: string;
  }): Headers {
    const headers = new Headers();
    headers.set("Accept", options.accept);
    headers.set("Authorization", `Bearer ${this.#token}`);
    if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    if (options.etag !== undefined) {
      headers.set("If-None-Match", options.etag);
    }
    if (options.idempotencyKey !== undefined) {
      headers.set("Idempotency-Key", options.idempotencyKey);
    }
    if (options.requestId !== undefined) {
      headers.set("X-Request-Id", options.requestId);
    }
    return headers;
  }

  #metadata(response: Response): RequestMetadata {
    const requestId = response.headers.get("X-Request-Id");
    return {
      status: response.status,
      etag: response.headers.get("ETag"),
      tick: parseHeaderInteger(response.headers.get("X-Ant-Tick")),
      requestId: requestId ?? null,
    };
  }

  async #withRetry<T>(
    operation: string,
    attempts: number,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const maximum = Math.max(1, attempts);
    let lastError: ProviderError | undefined;
    for (let attempt = 1; attempt <= maximum; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        if (signal?.aborted) {
          throw abortReason(signal);
        }
        if (!isProviderError(error)) {
          throw error;
        }
        const providerError = error;
        lastError = providerError;
        if (attempt >= maximum || !isRetryableProviderError(providerError)) {
          throw providerError;
        }
        const delay =
          providerError.retryAfterMs ??
          backoffDelay(attempt, this.#retryBaseDelayMs, this.#retryMaxDelayMs, this.#random);
        await this.#sleep(delay, signal);
      }
    }
    throw lastError ?? new ProviderUnavailable(`Provider ${operation} failed`);
  }

  async json<T>(options: JsonRequestOptions<T>): Promise<ConditionalResponse<T>> {
    return await this.#withRetry(
      options.operation,
      options.maxAttempts ?? this.#maxAttempts,
      options.signal,
      async () => await this.#jsonOnce(options),
    );
  }

  async #jsonOnce<T>(options: JsonRequestOptions<T>): Promise<ConditionalResponse<T>> {
    const abort = requestAbort(options.signal, options.timeoutMs ?? this.#timeoutMs);
    try {
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      const headers = this.#headers({
        accept: "application/json",
        body: options.body,
        ...(options.etag !== undefined ? { etag: options.etag } : {}),
        ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
      });
      const response = await this.#fetch(this.#url(options.path, options.query), {
        method: options.method ?? "GET",
        headers,
        signal: abort.signal,
        redirect: "error",
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
      const metadata = this.#metadata(response);
      if (response.status === 304) {
        await response.body?.cancel();
        return { notModified: true, ...metadata };
      }
      if (!response.ok) {
        const body = await readErrorText(response);
        throw providerHttpError(
          response.status,
          options.operation,
          response.headers,
          body,
          this.#token,
          this.#now(),
        );
      }
      if (response.status === 204) {
        await response.body?.cancel();
        throw new ProviderProtocol(
          `Provider ${options.operation} returned no body where a JSON body was required`,
          { status: response.status, requestId: metadata.requestId },
        );
      }
      const text = await readBoundedText(response, this.#maxJsonBytes, options.operation);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new ProviderProtocol(`Provider ${options.operation} returned malformed JSON`, {
          status: response.status,
          requestId: metadata.requestId,
          cause: error,
        });
      }
      const validated = options.schema.safeParse(parsed);
      if (!validated.success) {
        const issues = validated.error.issues
          .slice(0, 5)
          .map((issue) => {
            const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
            return `${path}: ${issue.message}`;
          })
          .join("; ");
        throw new ProviderProtocol(
          `Provider ${options.operation} returned an invalid payload (${issues})`,
          { status: response.status, requestId: metadata.requestId },
        );
      }
      return { notModified: false, data: validated.data, ...metadata };
    } catch (error) {
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      if (abort.timedOut()) {
        throw new ProviderUnavailable(`Provider ${options.operation} timed out`, {
          cause: error,
        });
      }
      if (isProviderError(error)) {
        throw error;
      }
      if (isAbortError(error)) {
        throw new ProviderUnavailable(`Provider ${options.operation} was aborted`, {
          cause: error,
        });
      }
      throw new ProviderUnavailable(`Provider ${options.operation} failed: network error`, {
        cause: error,
      });
    } finally {
      abort.dispose();
    }
  }

  async void(options: VoidRequestOptions): Promise<RequestMetadata> {
    return await this.#withRetry(
      options.operation,
      options.maxAttempts ?? this.#maxAttempts,
      options.signal,
      async () => await this.#voidOnce(options),
    );
  }

  async #voidOnce(options: VoidRequestOptions): Promise<RequestMetadata> {
    const abort = requestAbort(options.signal, options.timeoutMs ?? this.#timeoutMs);
    try {
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      const headers = this.#headers({
        accept: "application/json",
        body: options.body,
        ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
      });
      const response = await this.#fetch(this.#url(options.path, options.query), {
        method: options.method ?? "GET",
        headers,
        signal: abort.signal,
        redirect: "error",
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
      const metadata = this.#metadata(response);
      if (!response.ok) {
        const body = await readErrorText(response);
        throw providerHttpError(
          response.status,
          options.operation,
          response.headers,
          body,
          this.#token,
          this.#now(),
        );
      }
      await response.body?.cancel();
      return metadata;
    } catch (error) {
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      if (abort.timedOut()) {
        throw new ProviderUnavailable(`Provider ${options.operation} timed out`, {
          cause: error,
        });
      }
      if (isProviderError(error)) {
        throw error;
      }
      if (isAbortError(error)) {
        throw new ProviderUnavailable(`Provider ${options.operation} was aborted`, {
          cause: error,
        });
      }
      throw new ProviderUnavailable(`Provider ${options.operation} failed: network error`, {
        cause: error,
      });
    } finally {
      abort.dispose();
    }
  }

  errorFromResponse(response: Response, operation: string, body: string): ProviderError {
    return providerHttpError(
      response.status,
      operation,
      response.headers,
      body,
      this.#token,
      this.#now(),
    );
  }

  async openEventStream(options: EventStreamOptions): Promise<EventStreamConnection> {
    const abort = requestAbort(options.signal, this.#timeoutMs);
    try {
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      const headers = this.#headers({
        accept: "text/event-stream",
        ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
      });
      headers.set("Cache-Control", "no-cache");
      if (options.lastEventId !== undefined && options.lastEventId.length > 0) {
        headers.set("Last-Event-ID", options.lastEventId);
      }
      const response = await this.#fetch(this.#url(options.path), {
        method: "GET",
        headers,
        signal: abort.signal,
        redirect: "error",
      });
      abort.stopTimeout();
      const dispose = () => abort.dispose();
      return { response, dispose };
    } catch (error) {
      abort.dispose();
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      if (abort.timedOut()) {
        throw new ProviderUnavailable(`Provider ${options.operation} timed out`, {
          cause: error,
        });
      }
      if (isProviderError(error)) {
        throw error;
      }
      throw new ProviderUnavailable(`Provider ${options.operation} failed: network error`, {
        cause: error,
      });
    }
  }
}
