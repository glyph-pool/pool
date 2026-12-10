import type { ZodType } from "zod";
import packageJson from "../../package.json" with { type: "json" };
import {
  type GlyphHealth,
  type GlyphIdentity,
  type GlyphStatus,
  type GlyphTicks,
  glyphHealthSchema,
  glyphIdentitySchema,
  glyphStatusSchema,
  glyphTicksSchema,
  isGlyphIdentity,
} from "./contracts.ts";
import {
  GlyphCircuitOpenError,
  GlyphConfigurationError,
  GlyphNotFoundError,
  GlyphProtocolError,
  GlyphRateLimitError,
  GlyphRequestError,
  GlyphTimeoutError,
  GlyphTransportError,
  GlyphUnavailableError,
  isGlyphError,
  isRetryableGlyphError,
} from "./errors.ts";
import {
  backoffDelay,
  defaultSleep,
  type FetchLike,
  isAbortError,
  parseRetryAfterMs,
  readBoundedText,
  requestAbort,
  type Sleep,
} from "./http.ts";

export const GLYPH_HEALTH_TTL_MS = 10_000;
export const GLYPH_STATUS_TTL_MS = 5_000;
export const GLYPH_TICKS_TTL_MS = 2_000;
export const GLYPH_IDENTITY_TTL_MS = 5 * 60_000;
export const GLYPH_NOT_FOUND_TTL_MS = 60_000;

const STALE_FACTOR = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const CIRCUIT_OPEN_MS = 30_000;
const CIRCUIT_FAILURE_THRESHOLD = 5;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ATTEMPTS = 2;
const RETRY_BASE_MS = 200;
const RETRY_MAX_MS = 800;

const USER_AGENT = `glyph-pool/${packageJson.version}`;

export interface GlyphClientOptions {
  /** Bare origin of the Glyph API, e.g. `https://api.glyphq.org`. */
  baseUrl: string;
  fetch?: FetchLike;
  /** Per-attempt wall clock limit. */
  timeoutMs?: number;
  /** Total attempts for retryable failures. */
  maxAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxBodyBytes?: number;
  userAgent?: string;
  now?: () => number;
  sleep?: Sleep;
  random?: () => number;
}

export interface GlyphCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Skip a fresh cache entry and fetch once, retaining stale fallback. */
  forceRefresh?: boolean;
}

/**
 * A cached response. `fetchedAt` is when the upstream value was obtained;
 * `stale` means it is being served past its TTL while a refresh runs or after
 * a refresh failure.
 */
export interface GlyphResult<T> {
  data: T;
  fetchedAt: string;
  stale: boolean;
  etag: string | null;
}

interface CachedValue<T> {
  value: T;
  etag: string | null;
  fetchedAt: number;
  ttlMs: number;
}

interface NotFoundValue {
  notFound: true;
  fetchedAt: number;
}

type CacheEntry<T> = CachedValue<T> | NotFoundValue;

type RawResponse<T> =
  | { notModified: true; etag: string | null }
  | { notModified: false; data: T; etag: string | null };

function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new GlyphConfigurationError("Glyph API base URL is not a valid URL", { cause: error });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new GlyphConfigurationError("Glyph API base URL must use http or https");
  }
  if (
    url.pathname !== "/" ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new GlyphConfigurationError(
      "Glyph API base URL must be a bare origin without a path, query, fragment or credentials",
    );
  }
  return url.origin;
}

function positive(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!(resolved > 0) || !Number.isFinite(resolved)) {
    throw new GlyphConfigurationError(`Glyph ${name} must be a positive number`);
  }
  return resolved;
}

function entryResult<T>(entry: CacheEntry<T>, stale: boolean): GlyphResult<T> {
  if ("notFound" in entry) {
    throw new GlyphNotFoundError();
  }
  return {
    data: entry.value,
    fetchedAt: new Date(entry.fetchedAt).toISOString(),
    stale,
    etag: entry.etag,
  };
}

/**
 * Read-only client for the public Glyph API.
 *
 * Only the three allowlisted GET paths exist; there is no generic request
 * method and no write verb. Reads are cached per process with stale fallback,
 * single-flight refreshes, ETag revalidation and a circuit breaker. Glyph is
 * informational, so callers must treat every failure as optional data.
 */
export class GlyphClient {
  readonly #baseUrl: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #maxAttempts: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #maxBodyBytes: number;
  readonly #userAgent: string;
  readonly #now: () => number;
  readonly #sleep: Sleep;
  readonly #random: () => number;
  readonly #cache = new Map<string, CacheEntry<unknown>>();
  readonly #inflight = new Map<string, Promise<CacheEntry<unknown>>>();
  #failures: number[] = [];
  #openUntil = 0;

  constructor(options: GlyphClientOptions) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = positive(options.timeoutMs, 5_000, "timeout");
    this.#maxAttempts = Math.max(
      1,
      Math.floor(positive(options.maxAttempts, MAX_ATTEMPTS, "attempts")),
    );
    this.#retryBaseMs = Math.max(0, options.retryBaseMs ?? RETRY_BASE_MS);
    this.#retryMaxMs = Math.max(this.#retryBaseMs, options.retryMaxMs ?? RETRY_MAX_MS);
    this.#maxBodyBytes = Math.floor(positive(options.maxBodyBytes, MAX_BODY_BYTES, "body limit"));
    this.#userAgent = options.userAgent ?? USER_AGENT;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#random = options.random ?? Math.random;
  }

  async getHealth(options?: GlyphCallOptions): Promise<GlyphResult<GlyphHealth>> {
    return await this.#cached(
      "/healthz",
      "/healthz",
      glyphHealthSchema,
      GLYPH_HEALTH_TTL_MS,
      options,
    );
  }

  async getStatus(options?: GlyphCallOptions): Promise<GlyphResult<GlyphStatus>> {
    return await this.#cached(
      "/v1/status",
      "/v1/status",
      glyphStatusSchema,
      GLYPH_STATUS_TTL_MS,
      options,
    );
  }

  async getTicks(options?: GlyphCallOptions): Promise<GlyphResult<GlyphTicks>> {
    return await this.#cached(
      "/v1/ticks",
      "/v1/ticks",
      glyphTicksSchema,
      GLYPH_TICKS_TTL_MS,
      options,
    );
  }

  async getIdentity(
    identity: string,
    options?: GlyphCallOptions,
  ): Promise<GlyphResult<GlyphIdentity>> {
    if (!isGlyphIdentity(identity)) {
      throw new GlyphRequestError(400);
    }
    const path = `/v1/identities/${encodeURIComponent(identity)}`;
    return await this.#cached(path, path, glyphIdentitySchema, GLYPH_IDENTITY_TTL_MS, options);
  }

  /** Drop all cached responses; used by tests and by a deliberate re-warm. */
  clearCache(): void {
    this.#cache.clear();
  }

  async #cached<T>(
    key: string,
    path: string,
    schema: ZodType<T>,
    ttlMs: number,
    options?: GlyphCallOptions,
  ): Promise<GlyphResult<T>> {
    const now = this.#now();
    const existing = this.#cache.get(key) as CacheEntry<T> | undefined;

    if (existing && !options?.forceRefresh) {
      if ("notFound" in existing) {
        if (now - existing.fetchedAt < GLYPH_NOT_FOUND_TTL_MS) {
          throw new GlyphNotFoundError();
        }
        this.#cache.delete(key);
      } else {
        const age = now - existing.fetchedAt;
        if (age < existing.ttlMs) {
          return entryResult(existing, false);
        }
        if (age < existing.ttlMs * STALE_FACTOR) {
          void this.#refresh(key, path, schema, ttlMs, existing, options).catch(() => undefined);
          return entryResult(existing, true);
        }
      }
    }

    try {
      return entryResult(await this.#refresh(key, path, schema, ttlMs, existing, options), false);
    } catch (error) {
      if (
        existing !== undefined &&
        !("notFound" in existing) &&
        isGlyphError(error) &&
        isRetryableGlyphError(error)
      ) {
        return entryResult(existing, true);
      }
      throw error;
    }
  }

  async #refresh<T>(
    key: string,
    path: string,
    schema: ZodType<T>,
    ttlMs: number,
    existing: CacheEntry<T> | undefined,
    options?: GlyphCallOptions,
  ): Promise<CacheEntry<T>> {
    const pending = this.#inflight.get(key);
    if (pending) {
      return await (pending as Promise<CacheEntry<T>>);
    }

    const promise: Promise<CacheEntry<T>> = this.#fetchEntry(path, schema, ttlMs, existing, options)
      .then((entry) => {
        this.#cache.set(key, entry as CacheEntry<unknown>);
        return entry;
      })
      .finally(() => {
        if (this.#inflight.get(key) === (promise as Promise<CacheEntry<unknown>>)) {
          this.#inflight.delete(key);
        }
      });
    this.#inflight.set(key, promise as Promise<CacheEntry<unknown>>);
    return await promise;
  }

  async #fetchEntry<T>(
    path: string,
    schema: ZodType<T>,
    ttlMs: number,
    existing: CacheEntry<T> | undefined,
    options?: GlyphCallOptions,
  ): Promise<CacheEntry<T>> {
    const etag = existing !== undefined && !("notFound" in existing) ? existing.etag : null;

    try {
      const response = await this.#request(path, schema, etag, options);
      if (response.notModified) {
        if (existing === undefined || "notFound" in existing) {
          throw new GlyphProtocolError("Glyph API returned 304 without a cached body");
        }
        const refreshed: CachedValue<T> = {
          value: existing.value,
          etag: response.etag ?? existing.etag,
          fetchedAt: this.#now(),
          ttlMs,
        };
        return refreshed;
      }
      return {
        value: response.data,
        etag: response.etag,
        fetchedAt: this.#now(),
        ttlMs,
      };
    } catch (error) {
      if (error instanceof GlyphNotFoundError) {
        const notFound: NotFoundValue = { notFound: true, fetchedAt: this.#now() };
        return notFound;
      }
      throw error;
    }
  }

  #url(path: string): string {
    return `${this.#baseUrl}${path}`;
  }

  #checkCircuit(): void {
    const now = this.#now();
    if (this.#openUntil > now) {
      throw new GlyphCircuitOpenError(this.#openUntil - now);
    }
    if (this.#openUntil !== 0) {
      this.#openUntil = 0;
      this.#failures = [];
    }
  }

  #recordFailure(): void {
    const now = this.#now();
    this.#failures = this.#failures.filter((at) => now - at < CIRCUIT_WINDOW_MS);
    this.#failures.push(now);
    if (this.#failures.length >= CIRCUIT_FAILURE_THRESHOLD) {
      this.#openUntil = now + CIRCUIT_OPEN_MS;
      this.#failures = [];
    }
  }

  #recordSuccess(): void {
    this.#failures = [];
    this.#openUntil = 0;
  }

  async #request<T>(
    path: string,
    schema: ZodType<T>,
    etag: string | null,
    options?: GlyphCallOptions,
  ): Promise<RawResponse<T>> {
    const maxAttempts = options?.maxAttempts ?? this.#maxAttempts;
    for (let attempt = 1; ; attempt += 1) {
      this.#checkCircuit();
      try {
        const response = await this.#fetchOnce(path, schema, etag, options);
        this.#recordSuccess();
        return response;
      } catch (error) {
        if (!isGlyphError(error)) {
          throw error;
        }
        if (error instanceof GlyphCircuitOpenError) {
          throw error;
        }
        const retryable = isRetryableGlyphError(error);
        if (attempt >= maxAttempts || !retryable) {
          // A 4xx or schema mismatch is a client/contract issue, not an
          // upstream outage; only transient failures count toward the breaker.
          if (retryable) {
            this.#recordFailure();
          }
          throw error;
        }
        const wait =
          error instanceof GlyphRateLimitError && error.retryAfterMs !== null
            ? error.retryAfterMs
            : backoffDelay(attempt, this.#retryBaseMs, this.#retryMaxMs, this.#random);
        await this.#sleep(wait);
      }
    }
  }

  async #fetchOnce<T>(
    path: string,
    schema: ZodType<T>,
    etag: string | null,
    options?: GlyphCallOptions,
  ): Promise<RawResponse<T>> {
    const headers = new Headers();
    headers.set("Accept", "application/json");
    headers.set("User-Agent", this.#userAgent);
    if (etag !== null) {
      headers.set("If-None-Match", etag);
    }

    const timeoutMs = options?.timeoutMs ?? this.#timeoutMs;
    const abort = requestAbort(options?.signal, timeoutMs);
    try {
      const response = await this.#fetch(this.#url(path), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: abort.signal,
      });
      const status = response.status;

      if (status === 304) {
        await response.body?.cancel().catch(() => undefined);
        return { notModified: true, etag: response.headers.get("etag") ?? etag };
      }
      if (status === 404) {
        await response.body?.cancel().catch(() => undefined);
        throw new GlyphNotFoundError();
      }
      if (status === 429) {
        await response.body?.cancel().catch(() => undefined);
        throw new GlyphRateLimitError(
          parseRetryAfterMs(response.headers.get("Retry-After"), this.#now()),
        );
      }
      if (status >= 500) {
        await response.body?.cancel().catch(() => undefined);
        throw new GlyphUnavailableError(`Glyph API responded ${status}`, { status });
      }
      if (status >= 300) {
        await response.body?.cancel().catch(() => undefined);
        throw new GlyphProtocolError("Glyph API attempted a redirect");
      }
      if (status < 200 || status >= 300) {
        await response.body?.cancel().catch(() => undefined);
        throw new GlyphRequestError(status);
      }

      const text = await readBoundedText(response, this.#maxBodyBytes);
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new GlyphProtocolError("Glyph API response was not JSON");
      }
      const parsed = schema.safeParse(payload);
      if (!parsed.success) {
        throw new GlyphProtocolError();
      }
      return {
        notModified: false,
        data: parsed.data,
        etag: response.headers.get("etag"),
      };
    } catch (error) {
      if (abort.timedOut()) {
        throw new GlyphTimeoutError();
      }
      if (isGlyphError(error)) {
        throw error;
      }
      if (isAbortError(error)) {
        throw error;
      }
      throw new GlyphTransportError(undefined, { cause: error });
    } finally {
      abort.dispose();
    }
  }
}

export function createGlyphClient(options: GlyphClientOptions): GlyphClient {
  return new GlyphClient(options);
}
