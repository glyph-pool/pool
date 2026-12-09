import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { uuidv7 } from "uuidv7";
import packageJson from "../package.json" with { type: "json" };
import { auth } from "./auth/index.ts";
import { env } from "./config.ts";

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

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const requestId = requestIdFor(c);
    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);
    await next();
  });

  app.use(
    "*",
    cors({
      origin: (origin) => (origin === env.WEB_ORIGIN ? origin : undefined),
      credentials: true,
      allowHeaders: ["Content-Type", "Authorization", "X-Request-Id", "x-captcha-response"],
      exposeHeaders: ["set-auth-token", "X-Request-Id"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      maxAge: 600,
    }),
  );

  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.get("/v1/public/status", (c) =>
    c.json(
      {
        status: "ok",
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        environment: env.NODE_ENV,
      },
      200,
      { "Cache-Control": "no-store" },
    ),
  );

  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

  app.get("/v1/me", async (c) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) {
      return problem(
        c,
        401,
        "auth_required",
        "Authentication required",
        "A valid session cookie or bearer token is required.",
      );
    }

    return c.json({ user: session.user }, 200, { "Cache-Control": "no-store" });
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
