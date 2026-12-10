import { asc, count, desc, eq, gt } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { routePath } from "hono/route";
import { uuidv7 } from "uuidv7";
import packageJson from "../package.json" with { type: "json" };
import { openApiDocument } from "./api/openapi.ts";
import { readPublicNetwork } from "./api/public-network.ts";
import { readPublicStats } from "./api/public-stats.ts";
import { auth } from "./auth/index.ts";
import {
  authRateLimitChecks,
  consumeRateLimit,
  RateLimitStorageUnavailable,
} from "./auth/rate-limit.ts";
import { configurationStatus, env, isProduction } from "./config.ts";
import { db } from "./db/client.ts";
import { miners, session as sessionTable, user } from "./db/schema.ts";
import { ledgerRoutes } from "./ledger/routes.ts";
import { readAdminMiningOverview, readMiningMetrics } from "./mining/admin.ts";
import { registerMiningRoutes } from "./mining/artifacts.ts";
import { invalidateRigSessions, invalidateUserSessions } from "./mining/gateway.ts";
import {
  isMetricsAuthorized,
  METRICS_CONTENT_TYPE,
  metrics,
  recordHttpRequest,
  renderMetrics,
} from "./observability/metrics.ts";
import { checkReadiness } from "./readiness.ts";
import { rigRoutes } from "./rigs/routes.ts";
import { readAccountingMetrics } from "./runtime/accounting.ts";
import { readOperatorStatus } from "./runtime/operator.ts";
import { getMiningRuntimeStatus, publicMiningStatus } from "./runtime/status.ts";

const SERVICE_NAME = "glyph-pool";
const SERVICE_VERSION = packageJson.version;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export interface AppVariables {
  requestId: string;
}

export type AppEnv = { Variables: AppVariables };

export type ProblemStatus = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503;

interface ProblemDetails {
  type: string;
  title: string;
  status: ProblemStatus;
  detail: string;
  instance: string;
  code: string;
  requestId: string;
}

function problem(
  c: Context<AppEnv>,
  status: ProblemStatus,
  code: string,
  title: string,
  detail: string,
): Response {
  const body: ProblemDetails = {
    type: `https://pool.glyphq.org/problems/${code.replaceAll("_", "-")}`,
    title,
    status,
    detail,
    instance: c.req.path,
    code,
    requestId: c.get("requestId"),
  };

  return c.json(body, status, { "Content-Type": "application/problem+json" });
}

function requestIdFor(c: Context<AppEnv>): string {
  const incoming = c.req.header("X-Request-Id")?.trim();
  return incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : uuidv7();
}

/**
 * Matched route template for metric labels, never the raw path: `/v1/tasks/…`
 * must stay one series instead of one per content hash.
 */
function routeTemplate(c: Context<AppEnv>): string {
  try {
    const path = routePath(c, -1);
    return path.length > 0 && path !== "*" && path !== "/*" ? path : "unmatched";
  } catch {
    return "unmatched";
  }
}

function authRequired(c: Context<AppEnv>): Response {
  return problem(
    c,
    401,
    "auth_required",
    "Authentication required",
    "A valid session cookie is required.",
  );
}

async function resolveSession(c: Context<AppEnv>) {
  return await auth.api.getSession({ headers: c.req.raw.headers });
}

function clientIp(c: Context<AppEnv>): string {
  const cloudflare = c.req.header("cf-connecting-ip")?.trim();
  if (cloudflare) {
    return cloudflare;
  }
  // Local development has no proxy. Production without a trusted client IP
  // shares one fail-closed bucket instead of trusting a spoofable header.
  return isProduction ? "unknown" : "local";
}

async function requestedUsername(request: Request): Promise<string | null> {
  try {
    const body = (await request.clone().json()) as { username?: unknown };
    return typeof body.username === "string" ? body.username.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * User targeted by an admin ban, if this request is one. The body is cloned
 * because better-auth consumes the original. Purely a routing hint: the ban
 * is applied (or rejected) by the auth handler, and only a successful response
 * closes live GPP sessions.
 */
async function adminBanTarget(request: Request): Promise<string | null> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/api/auth/admin/ban-user") {
    return null;
  }
  try {
    const body = (await request.clone().json()) as { userId?: unknown };
    // better-auth coerces the id; keep the routing hint identical to its body.
    if (typeof body.userId !== "string" && typeof body.userId !== "number") return null;
    const userId = String(body.userId);
    return userId.length > 0 ? userId : null;
  } catch {
    return null;
  }
}

function rateLimited(c: Context<AppEnv>, retryAfterSeconds: number, limit: number): Response {
  const response = problem(
    c,
    429,
    "rate_limited",
    "Too many requests",
    "Too many authentication attempts. Try again later.",
  );
  response.headers.set("Retry-After", String(retryAfterSeconds));
  response.headers.set("RateLimit-Limit", String(limit));
  response.headers.set("RateLimit-Remaining", "0");
  response.headers.set("RateLimit-Reset", String(retryAfterSeconds));
  return response;
}

/**
 * Enforces the per-IP and per-IP+username auth budget on top of Better Auth's
 * path-level limiter. Disabled outside production (local development and the
 * test suite) but mandatory in production via config validation.
 */
async function enforceAuthRateLimit(c: Context<AppEnv>): Promise<Response | null> {
  if (!isProduction) {
    return null;
  }

  const path = c.req.path;
  const checks = authRateLimitChecks(path, clientIp(c), await requestedUsername(c.req.raw));
  for (const check of checks) {
    const decision = await consumeRateLimit(check.key, {
      window: check.window,
      max: check.max,
    });
    if (!decision.allowed) {
      return rateLimited(c, decision.retryAfterSeconds ?? check.window, decision.limit);
    }
  }
  return null;
}

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const requestId = requestIdFor(c);
    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);
    await next();
  });

  app.use("*", async (c, next) => {
    const startedAt = performance.now();
    let status = 500;
    try {
      await next();
      status = c.res.status;
    } finally {
      recordHttpRequest(
        c.req.method,
        routeTemplate(c),
        status,
        Math.max(0, (performance.now() - startedAt) / 1000),
      );
    }
  });

  app.use(
    "*",
    cors({
      origin: (origin) => (origin === env.WEB_ORIGIN ? origin : undefined),
      credentials: true,
      allowHeaders: ["Content-Type", "Authorization", "X-Request-Id", "x-captcha-response"],
      exposeHeaders: ["X-Request-Id"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      maxAge: 600,
    }),
  );

  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.get("/readyz", async (c) => {
    const report = await checkReadiness();
    return c.json(report, report.ready ? 200 : 503, { "Cache-Control": "no-store" });
  });

  // Internal scrape endpoint. An unset token, a missing header and a bad token
  // are indistinguishable from an unknown route so the endpoint is never
  // advertised or usable without configuration.
  app.get("/metrics", async (c) => {
    if (!isMetricsAuthorized(c.req.header("Authorization"), env.METRICS_TOKEN)) {
      return problem(c, 404, "not_found", "Not found", "The requested resource does not exist.");
    }

    const [readiness, mining, accounting] = await Promise.all([
      checkReadiness(),
      readMiningMetrics().catch(() => null),
      readAccountingMetrics().catch(() => null),
    ]);
    const memory = process.memoryUsage();
    const uptimeSeconds = process.uptime();
    const body = renderMetrics(metrics, {
      runtime: getMiningRuntimeStatus(),
      readiness,
      mining,
      accounting,
      now: Date.now(),
      uptimeSeconds,
      memory: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal },
      version: SERVICE_VERSION,
      environment: env.NODE_ENV,
    });

    return c.body(body, 200, {
      "Content-Type": METRICS_CONTENT_TYPE,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
  });

  app.get("/openapi.json", (c) =>
    c.json(openApiDocument, 200, { "Cache-Control": "public, max-age=300" }),
  );

  app.get("/v1/public/stats", async (c) => {
    const [stats, network] = await Promise.all([readPublicStats(), readPublicNetwork()]);
    return c.json(
      {
        status: "ok",
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        environment: env.NODE_ENV,
        mining: publicMiningStatus(),
        ...stats,
        ...(network === null ? {} : { network }),
      },
      200,
      { "Cache-Control": "public, max-age=5, stale-while-revalidate=30" },
    );
  });

  app.get("/v1/public/status", (c) =>
    c.json(
      {
        status: "ok",
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        environment: env.NODE_ENV,
        mining: publicMiningStatus(),
      },
      200,
      { "Cache-Control": "no-store" },
    ),
  );

  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    try {
      const limited = await enforceAuthRateLimit(c);
      if (limited) {
        return limited;
      }
      const bannedUser = await adminBanTarget(c.req.raw);
      const response = await auth.handler(c.req.raw);
      // A ban revokes browser sessions inside better-auth; the rig credential
      // has no browser session, so live GPP sessions are closed explicitly.
      if (bannedUser !== null && response.ok) {
        invalidateUserSessions(bannedUser);
      }
      return response;
    } catch (error) {
      if (error instanceof RateLimitStorageUnavailable) {
        return problem(
          c,
          503,
          "auth_unavailable",
          "Authentication temporarily unavailable",
          "Auth rate limiting storage is unavailable.",
        );
      }
      throw error;
    }
  });

  // Revocation and rotation change durable rig state inside the route; the
  // live GPP session for that rig is terminated as soon as the mutation
  // succeeds instead of lingering until the miner reconnects.
  app.use("/v1/rigs/:id/rotate", async (c, next) => {
    await next();
    if (c.req.method === "POST" && c.res.status === 200) {
      const rigId = c.req.param("id");
      if (rigId) invalidateRigSessions(rigId);
    }
  });
  app.use("/v1/rigs/:id", async (c, next) => {
    await next();
    if (c.req.method === "DELETE" && c.res.status === 204) {
      const rigId = c.req.param("id");
      if (rigId) invalidateRigSessions(rigId);
    }
  });

  app.route("/v1", rigRoutes);
  app.route("/v1", ledgerRoutes);
  registerMiningRoutes(app);

  app.get("/v1/me", async (c) => {
    const session = await resolveSession(c);
    if (!session) {
      return authRequired(c);
    }

    return c.json({ user: session.user }, 200, { "Cache-Control": "no-store" });
  });

  app.get("/v1/me/overview", async (c) => {
    const session = await resolveSession(c);
    if (!session) {
      return authRequired(c);
    }

    const [minerProfile, minerCount] = await Promise.all([
      db
        .select({ displayName: miners.displayName, createdAt: miners.createdAt })
        .from(miners)
        .where(eq(miners.userId, session.user.id))
        .orderBy(asc(miners.createdAt))
        .limit(1),
      db.select({ value: count() }).from(miners).where(eq(miners.userId, session.user.id)),
    ]);

    return c.json(
      {
        user: {
          id: session.user.id,
          username: session.user.username,
          displayUsername: session.user.displayUsername ?? null,
          role: session.user.role,
          createdAt: session.user.createdAt,
        },
        miner: minerProfile[0] ?? null,
        miners: minerCount[0]?.value ?? 0,
        session: { expiresAt: session.session.expiresAt },
        pool: {
          status: "ok",
          version: SERVICE_VERSION,
          environment: env.NODE_ENV,
        },
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.get("/v1/admin/overview", async (c) => {
    const session = await resolveSession(c);
    if (!session) {
      return authRequired(c);
    }
    if (session.user.role !== "admin") {
      return problem(
        c,
        403,
        "forbidden",
        "Forbidden",
        "An admin role is required for this resource.",
      );
    }

    const [usersTotal, admins, banned, activeSessions, minerProfiles, recentUsers] =
      await Promise.all([
        db.select({ value: count() }).from(user),
        db.select({ value: count() }).from(user).where(eq(user.role, "admin")),
        db.select({ value: count() }).from(user).where(eq(user.banned, true)),
        db
          .select({ value: count() })
          .from(sessionTable)
          .where(gt(sessionTable.expiresAt, new Date())),
        db.select({ value: count() }).from(miners),
        db
          .select({
            username: user.username,
            role: user.role,
            createdAt: user.createdAt,
            banned: user.banned,
          })
          .from(user)
          .orderBy(desc(user.createdAt))
          .limit(10),
      ]);

    return c.json(
      {
        users: {
          total: usersTotal[0]?.value ?? 0,
          admins: admins[0]?.value ?? 0,
          banned: banned[0]?.value ?? 0,
        },
        sessions: { active: activeSessions[0]?.value ?? 0 },
        miners: { profiles: minerProfiles[0]?.value ?? 0 },
        system: {
          environment: env.NODE_ENV,
          version: SERVICE_VERSION,
          uptimeSeconds: Math.floor(process.uptime()),
          ...configurationStatus,
          mining: getMiningRuntimeStatus(),
        },
        recentUsers,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.get("/v1/admin/status", async (c) => {
    const session = await resolveSession(c);
    if (!session) return authRequired(c);
    if (session.user.role !== "admin") {
      return problem(
        c,
        403,
        "forbidden",
        "Forbidden",
        "An admin role is required for this resource.",
      );
    }
    const status = await readOperatorStatus();
    return c.json(status, 200, { "Cache-Control": "no-store" });
  });

  app.get("/v1/admin/mining/overview", async (c) => {
    const session = await resolveSession(c);
    if (!session) return authRequired(c);
    if (session.user.role !== "admin") {
      return problem(
        c,
        403,
        "forbidden",
        "Forbidden",
        "An admin role is required for this resource.",
      );
    }
    const rawEpoch = c.req.query("epoch");
    const epoch = rawEpoch === undefined ? null : Number(rawEpoch);
    if (epoch !== null && (!Number.isInteger(epoch) || epoch < 0 || epoch > 1_000_000_000)) {
      return problem(
        c,
        400,
        "validation_failed",
        "Invalid epoch",
        "epoch must be a non-negative integer.",
      );
    }
    const overview = await readAdminMiningOverview(epoch);
    return c.json(overview, 200, { "Cache-Control": "no-store" });
  });

  app.notFound((c) =>
    problem(c, 404, "not_found", "Not found", "The requested resource does not exist."),
  );

  app.onError((error, c) => {
    const requestId = c.get("requestId");
    console.error(JSON.stringify({ level: "error", requestId, error: error.message }));
    return problem(
      c,
      500,
      "internal",
      "Internal server error",
      "The request could not be completed.",
    );
  });

  return app;
}

export const app = createApp();
