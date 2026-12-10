import { GlyphProtocolError } from "./errors.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (milliseconds: number) => Promise<void>;

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

export function defaultSleep(milliseconds: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, milliseconds);
  return promise;
}

/** Full-jitter exponential delay, capped at `maximum`. */
export function backoffDelay(
  attempt: number,
  base: number,
  maximum: number,
  random: () => number,
): number {
  const ceiling = Math.min(maximum, base * 2 ** Math.max(0, attempt - 1));
  const sample = random();
  const jitter = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 0.999_999) : 0;
  return Math.floor(jitter * ceiling);
}

export function parseRetryAfterMs(value: string | null, now = Date.now()): number | null {
  if (value === null || value.trim().length === 0) {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/**
 * Read at most `maximumBytes` as UTF-8. A response that declares or streams
 * more is a protocol failure, not a truncated parse.
 */
export async function readBoundedText(response: Response, maximumBytes: number): Promise<string> {
  const body = response.body;
  if (!body) {
    return "";
  }
  const declared = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    await body.cancel().catch(() => undefined);
    throw new GlyphProtocolError(`Glyph API response exceeded the ${maximumBytes} byte limit`);
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      if (chunk.value.byteLength > maximumBytes - total) {
        await body.cancel().catch(() => undefined);
        throw new GlyphProtocolError(`Glyph API response exceeded the ${maximumBytes} byte limit`);
      }
      chunks.push(chunk.value);
      total += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export interface RequestAbort {
  readonly signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
}

/** Combines the caller's signal with a per-attempt wall-clock limit. */
export function requestAbort(caller: AbortSignal | undefined, timeoutMs: number): RequestAbort {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(caller?.reason);
  if (caller?.aborted) {
    controller.abort(caller.reason);
  } else {
    caller?.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Glyph API request timed out.", "TimeoutError"));
  }, timeoutMs);

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onAbort);
    },
  };
}
