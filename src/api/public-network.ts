import { env } from "../config.ts";
import { createGlyphClient, type GlyphClient } from "../glyph/index.ts";

export interface PublicNetworkStatus {
  /** Upstream status string when Glyph provides one. */
  status: string | null;
  tick: number | null;
  epoch: number | null;
  /** When the upstream value was fetched, not when this response was built. */
  asOf: string;
  stale: boolean;
}

let client: GlyphClient | null | undefined;

function glyphClient(): GlyphClient | null {
  if (!env.GLYPH_API_URL) {
    return null;
  }
  client ??= createGlyphClient({
    baseUrl: env.GLYPH_API_URL,
    // Public stats must not wait on a slow upstream for long; cached values
    // are served immediately and a stale entry is the fallback.
    timeoutMs: 2_000,
    maxAttempts: 1,
  });
  return client;
}

/**
 * Optional Glyph network context for public stats.
 *
 * Returns null when Glyph is not configured or unavailable. Fields the
 * upstream did not provide stay null; the pool never estimates a tick/epoch.
 */
export async function readPublicNetwork(): Promise<PublicNetworkStatus | null> {
  const active = glyphClient();
  if (!active) {
    return null;
  }
  try {
    const result = await active.getStatus();
    return {
      status: result.data.status ?? null,
      tick: result.data.tick ?? null,
      epoch: result.data.epoch ?? null,
      asOf: result.fetchedAt,
      stale: result.stale,
    };
  } catch {
    return null;
  }
}

/** Test seam: forget the lazily built client so a changed env is honoured. */
export function resetGlyphClientForTests(): void {
  client = undefined;
}
