import { z } from "zod";

/**
 * Boundary schemas for the public Glyph API.
 *
 * Only the fields the pool displays are typed. `.passthrough()` keeps upstream
 * additions visible to callers instead of silently dropping them, while the
 * client never dereferences an untyped field.
 */

export const glyphHealthSchema = z
  .object({
    status: z.string().min(1),
  })
  .passthrough();

export type GlyphHealth = z.infer<typeof glyphHealthSchema>;

/** Network status and current tick/epoch context for dashboards. */
export const glyphStatusSchema = z
  .object({
    status: z.string().min(1).optional(),
    tick: z.number().int().nonnegative().optional(),
    epoch: z.number().int().nonnegative().optional(),
    timestamp: z.string().min(1).optional(),
  })
  .passthrough();

export type GlyphStatus = z.infer<typeof glyphStatusSchema>;

export const glyphTickSchema = z
  .object({
    tick: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative().optional(),
    timestamp: z.string().min(1).optional(),
  })
  .passthrough();

export type GlyphTick = z.infer<typeof glyphTickSchema>;

/** Recent ticks for public charts and sanity display. */
export const glyphTicksSchema = z
  .object({
    ticks: z.array(glyphTickSchema),
  })
  .passthrough();

export type GlyphTicks = z.infer<typeof glyphTicksSchema>;

/** A public identity label; the pool never joins this into pool stats. */
export const glyphIdentitySchema = z
  .object({
    identity: z.string().min(1),
    label: z.string().nullable().optional(),
  })
  .passthrough();

export type GlyphIdentity = z.infer<typeof glyphIdentitySchema>;

/** Paths the client is allowed to request. No generic passthrough exists. */
export const GLYPH_PATHS = ["/healthz", "/v1/status", "/v1/ticks"] as const;

export type GlyphStaticPath = (typeof GLYPH_PATHS)[number];

/** Glyph identities are opaque display keys, never Qubic payout addresses. */
const IDENTITY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function isGlyphIdentity(value: string): boolean {
  return IDENTITY_PATTERN.test(value);
}
