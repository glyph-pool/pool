import { ProviderProtocol } from "./errors.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type Sleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

export function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };
  const onAbort = () => {
    cleanup();
    reject(abortReason(signal as AbortSignal));
  };
  const timer = setTimeout(() => {
    cleanup();
    resolve();
  }, milliseconds);
  signal?.addEventListener("abort", onAbort, { once: true });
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

export function parseHeaderInteger(value: string | null): number | null {
  if (value === null || value.trim().length === 0) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

interface LimitedText {
  text: string;
  exceeded: boolean;
}

async function readTextWithLimit(response: Response, maximumBytes: number): Promise<LimitedText> {
  const body = response.body;
  if (!body) {
    return { text: "", exceeded: false };
  }
  const declared = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    try {
      await body.cancel();
    } catch {
      // The stream may already be closed.
    }
    return { text: "", exceeded: true };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      const remaining = maximumBytes - total;
      if (chunk.value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(chunk.value.subarray(0, remaining));
          total += remaining;
        }
        exceeded = true;
        break;
      }
      chunks.push(chunk.value);
      total += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (exceeded) {
    try {
      await body.cancel();
    } catch {
      // The stream may already be closed.
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), exceeded };
}

export async function readBoundedText(
  response: Response,
  maximumBytes: number,
  operation: string,
): Promise<string> {
  const result = await readTextWithLimit(response, maximumBytes);
  if (result.exceeded) {
    throw new ProviderProtocol(
      `Provider ${operation} response exceeded the ${maximumBytes} byte limit`,
      { status: response.status },
    );
  }
  return result.text;
}

export async function readErrorText(response: Response, maximumBytes = 65_536): Promise<string> {
  const result = await readTextWithLimit(response, maximumBytes);
  return result.text;
}

export interface RequestAbort {
  readonly signal: AbortSignal;
  timedOut(): boolean;
  stopTimeout(): void;
  dispose(): void;
}

/** Combines the caller's signal with a per-request timeout. */
export function requestAbort(caller: AbortSignal | undefined, timeoutMs: number): RequestAbort {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(caller ? abortReason(caller) : undefined);
  if (caller?.aborted) {
    controller.abort(abortReason(caller));
  } else {
    caller?.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("The provider request timed out.", "TimeoutError"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    stopTimeout: () => clearTimeout(timer),
    dispose: () => {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onAbort);
    },
  };
}
