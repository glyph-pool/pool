import type { Env } from "../config.ts";
import { DescentWorker, type DescentWorkerOptions } from "./worker.ts";

/** Interval knobs for the descent worker, resolved once at runtime start. */
export interface DescentRuntimeConfig {
  enabled: boolean;
  intervalMs: number;
  identities: readonly string[] | null;
  maxDesigns: number;
}

export function resolveDescentRuntimeConfig(source: Env): DescentRuntimeConfig {
  return {
    enabled: source.GLYPH_DESCENT_ENABLED,
    intervalMs: source.GLYPH_DESCENT_INTERVAL_MS,
    identities: source.GLYPH_DESCENT_IDENTITIES.length > 0 ? source.GLYPH_DESCENT_IDENTITIES : null,
    maxDesigns: source.GLYPH_DESCENT_MAX_DESIGNS,
  };
}

export interface DescentWorkerHandle {
  stop(): void;
}

/** Start the interval-driven worker; the caller owns the stop closure. */
export function startDescentWorker(options: DescentWorkerOptions): DescentWorkerHandle {
  const worker = new DescentWorker(options);
  worker.start();
  return worker;
}
