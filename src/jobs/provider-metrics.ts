import { metrics } from "../observability/metrics.ts";
import { isProviderError } from "../provider/index.ts";

/**
 * Methods that are intentionally not timed as one request. `antEvents` is a
 * long-lived stream with its own reconnect metrics; the rest are one logical
 * provider call (including the client's own retries).
 */
const STREAM_METHODS: Record<string, true> = { antEvents: true };

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (!("then" in value)) return false;
  return typeof value.then === "function";
}

/**
 * Wrap a provider client so every public call reports real outcome and
 * latency. The proxy forwards to the original object, so private fields,
 * `instanceof` and method identity stay intact for the client itself.
 */
export function instrumentProviderClient<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property !== "string") {
        return value;
      }
      if (STREAM_METHODS[property] === true) {
        return value.bind(target);
      }
      return async (...args: unknown[]) => {
        const startedAt = performance.now();
        const operation = property;
        try {
          const result = value.apply(target, args);
          const resolved = isPromiseLike(result) ? await result : result;
          metrics.incrementCounter(
            "glyph_pool_provider_requests_total",
            "Provider client calls by operation and outcome.",
            { operation, outcome: "ok" },
          );
          return resolved;
        } catch (error) {
          metrics.incrementCounter(
            "glyph_pool_provider_requests_total",
            "Provider client calls by operation and outcome.",
            { operation, outcome: "error" },
          );
          metrics.incrementCounter(
            "glyph_pool_provider_errors_total",
            "Provider client failures by operation and provider error code.",
            { operation, code: isProviderError(error) ? error.code : "unknown" },
          );
          throw error;
        } finally {
          metrics.observeHistogram(
            "glyph_pool_provider_request_duration_seconds",
            "Provider client call duration in seconds by operation.",
            (performance.now() - startedAt) / 1000,
            { operation },
          );
        }
      };
    },
  });
}
