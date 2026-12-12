import { getSessionCookie } from "better-auth/cookies";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { auth } from "../auth/index.ts";
import { env } from "../config.ts";
import type { AccountingMode } from "../ledger/service.ts";
import {
  authRequired,
  conflict,
  forbidden,
  notFound,
  problem,
  type RigAppEnv,
  validationFailed,
} from "./http.ts";
import {
  consumeRateLimit,
  type RateLimitResult,
  RIG_CREATE_RATE_LIMIT,
  RIG_ROTATE_RATE_LIMIT,
} from "./rate-limit.ts";
import {
  createRig,
  listRigs,
  type RigSummary,
  type RigTelemetrySummary,
  renameRig,
  revokeRig,
  rotateRigToken,
} from "./service.ts";

const rigNameSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Must not be empty.")
    .max(64, "Must be at most 64 characters.")
    .refine(
      (value) =>
        [...value].every((character) => {
          const code = character.codePointAt(0) ?? 0;
          return code > 0x1f && code !== 0x7f;
        }),
      "Must not contain control characters.",
    ),
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TRUSTED_ORIGINS = new Set(
  [env.WEB_ORIGIN, env.BETTER_AUTH_URL].map((value) => new URL(value).origin),
);

interface BrowserSession {
  user: { id: string };
}

/**
 * Resolve a browser session from the cookie only.
 *
 * Rig management is a browser surface: an Authorization header without the
 * session cookie must not reach it, even if another auth path accepts bearers.
 */
async function resolveBrowserSession(c: Context<RigAppEnv>): Promise<BrowserSession | null> {
  const cookie = c.req.header("Cookie");
  if (!cookie || !getSessionCookie(c.req.raw.headers)) {
    return null;
  }

  const headers = new Headers();
  headers.set("cookie", cookie);
  const session = await auth.api.getSession({ headers });
  return session ? { user: { id: session.user.id } } : null;
}

function isTrustedOrigin(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  try {
    return TRUSTED_ORIGINS.has(new URL(value).origin);
  } catch {
    return false;
  }
}

/**
 * CSRF guard for cookie-authenticated mutations.
 *
 * Browsers send `Origin` on unsafe requests; a present but untrusted origin is
 * always rejected. Requests without any browser origin metadata come from
 * non-browser clients, which CSRF cannot target, so they are allowed. The
 * `Sec-Fetch-Site` check catches a cross-site browser even if a proxy strips
 * `Origin`.
 */
function mutationOriginCheck(c: Context<RigAppEnv>): Response | null {
  if (c.req.header("Sec-Fetch-Site") === "cross-site") {
    return forbidden(c, "Cross-site requests are not allowed for this resource.");
  }

  const origin = c.req.header("Origin");
  if (origin !== undefined) {
    return isTrustedOrigin(origin)
      ? null
      : forbidden(c, "Request origin is not allowed for this resource.");
  }

  const referer = c.req.header("Referer");
  if (referer !== undefined && !isTrustedOrigin(referer)) {
    return forbidden(c, "Request origin is not allowed for this resource.");
  }

  return null;
}

function rateLimitHeaders(c: Context<RigAppEnv>, result: RateLimitResult): void {
  c.header("RateLimit-Limit", String(result.limit));
  c.header("RateLimit-Remaining", String(result.remaining));
  c.header("RateLimit-Reset", String(result.retryAfterSeconds));
}

function rateLimited(c: Context<RigAppEnv>, result: RateLimitResult): Response {
  c.header("Retry-After", String(result.retryAfterSeconds));
  return problem(
    c,
    429,
    "rate_limited",
    "Rate limit exceeded",
    "Too many rig credential operations. Retry later.",
  );
}

async function readJson(c: Context<RigAppEnv>): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

function rigIdFor(c: Context<RigAppEnv>): string | null {
  const id = c.req.param("id");
  if (!id || !UUID_PATTERN.test(id)) {
    return null;
  }
  return id;
}

function serializeRig(
  rig: RigSummary & { mode?: AccountingMode; telemetry?: RigTelemetrySummary | null },
) {
  return {
    id: rig.id,
    name: rig.name,
    tokenPrefix: rig.tokenPrefix,
    createdAt: rig.createdAt.toISOString(),
    lastSeenAt: rig.lastSeenAt?.toISOString() ?? null,
    revokedAt: rig.revokedAt?.toISOString() ?? null,
    rotatedAt: rig.rotatedAt?.toISOString() ?? null,
    ...(rig.mode === undefined ? {} : { mode: rig.mode }),
    ...(rig.telemetry === undefined
      ? {}
      : {
          telemetry:
            rig.telemetry === null
              ? null
              : {
                  epoch: rig.telemetry.epoch,
                  sampledAt: rig.telemetry.sampledAt.toISOString(),
                  windowMs: rig.telemetry.windowMs,
                  hashesPerSecond: rig.telemetry.hashesPerSecond,
                  devices: rig.telemetry.devices,
                  details: rig.telemetry.details,
                  backend: rig.telemetry.backend,
                  threads: rig.telemetry.threads,
                  jobId: rig.telemetry.jobId,
                  shares: rig.telemetry.shares,
                  state: rig.telemetry.state,
                  errorCode: rig.telemetry.errorCode,
                  errorMessage: rig.telemetry.errorMessage,
                  lanes: rig.telemetry.lanes.map((lane) => ({
                    lane: lane.lane,
                    identity: lane.identity,
                    jobId: lane.jobId,
                    state: lane.state,
                    hashesPerSecond: lane.hashesPerSecond,
                    updatedAt: lane.updatedAt.toISOString(),
                  })),
                },
        }),
  };
}

export const rigRoutes = new Hono<RigAppEnv>();

rigRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});

rigRoutes.post("/rigs", async (c) => {
  const session = await resolveBrowserSession(c);
  if (!session) {
    return authRequired(c);
  }

  const originError = mutationOriginCheck(c);
  if (originError) {
    return originError;
  }

  const rate = await consumeRateLimit(`rig:create:${session.user.id}`, RIG_CREATE_RATE_LIMIT);
  rateLimitHeaders(c, rate);
  if (!rate.allowed) {
    return rateLimited(c, rate);
  }

  const parsed = rigNameSchema.safeParse(await readJson(c));
  if (!parsed.success) {
    return validationFailed(c, parsed.error);
  }

  const issued = await createRig(session.user.id, parsed.data.name);
  return c.json({ rig: serializeRig(issued.rig), token: issued.token }, 201, {
    "Cache-Control": "no-store",
  });
});

rigRoutes.get("/rigs", async (c) => {
  const session = await resolveBrowserSession(c);
  if (!session) {
    return authRequired(c);
  }

  const rigs = await listRigs(session.user.id);
  return c.json({ rigs: rigs.map(serializeRig) }, 200, { "Cache-Control": "no-store" });
});

rigRoutes.patch("/rigs/:id", async (c) => {
  const session = await resolveBrowserSession(c);
  if (!session) {
    return authRequired(c);
  }

  const originError = mutationOriginCheck(c);
  if (originError) {
    return originError;
  }

  const rigId = rigIdFor(c);
  if (!rigId) {
    return notFound(c);
  }

  const parsed = rigNameSchema.safeParse(await readJson(c));
  if (!parsed.success) {
    return validationFailed(c, parsed.error);
  }

  const result = await renameRig(session.user.id, rigId, parsed.data.name);
  if (!result.ok) {
    return result.reason === "not_found"
      ? notFound(c)
      : conflict(c, "rig_revoked", "A revoked rig cannot be renamed.");
  }

  return c.json({ rig: serializeRig(result.rig) }, 200, { "Cache-Control": "no-store" });
});

rigRoutes.delete("/rigs/:id", async (c) => {
  const session = await resolveBrowserSession(c);
  if (!session) {
    return authRequired(c);
  }

  const originError = mutationOriginCheck(c);
  if (originError) {
    return originError;
  }

  const rigId = rigIdFor(c);
  if (!rigId) {
    return notFound(c);
  }

  const result = await revokeRig(session.user.id, rigId);
  if (!result.ok) {
    return result.reason === "not_found"
      ? notFound(c)
      : conflict(c, "rig_revoked", "The rig is already revoked.");
  }

  return c.body(null, 204, { "Cache-Control": "no-store" });
});

rigRoutes.post("/rigs/:id/rotate", async (c) => {
  const session = await resolveBrowserSession(c);
  if (!session) {
    return authRequired(c);
  }

  const originError = mutationOriginCheck(c);
  if (originError) {
    return originError;
  }

  const rigId = rigIdFor(c);
  if (!rigId) {
    return notFound(c);
  }

  const rate = await consumeRateLimit(`rig:rotate:${session.user.id}`, RIG_ROTATE_RATE_LIMIT);
  rateLimitHeaders(c, rate);
  if (!rate.allowed) {
    return rateLimited(c, rate);
  }

  const result = await rotateRigToken(session.user.id, rigId);
  if (!result.ok) {
    return result.reason === "not_found"
      ? notFound(c)
      : conflict(c, "rig_revoked", "A revoked rig cannot be rotated.");
  }

  return c.json({ rig: serializeRig(result.rig), token: result.token }, 200, {
    "Cache-Control": "no-store",
  });
});
