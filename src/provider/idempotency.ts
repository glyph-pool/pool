import { createHash } from "node:crypto";

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/** RFC 8785-shaped canonical JSON for stable hashing (sufficient for JSON values). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/**
 * Deterministic key for one mutation. Callers pass their durable share/alert ID
 * when they have one so every retry reuses the same key and payload hash.
 */
export function idempotencyKey(prefix: string, payload: unknown): string {
  return `${prefix}-${digest(payload).slice(0, 32)}`;
}

export function submissionIdempotencyKey(payload: unknown): string {
  return idempotencyKey("ant", payload);
}
