import type { Context } from "hono";
import type { z } from "zod";

export interface RigAppVariables {
  requestId: string;
}

export type RigAppEnv = { Variables: RigAppVariables };

export type RigProblemStatus = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500;

export interface ProblemDetails {
  type: string;
  title: string;
  status: RigProblemStatus;
  detail: string;
  instance: string;
  code: string;
  requestId: string;
  errors?: Array<{ path: string; code: string; message: string }>;
}

export function problem(
  c: Context<RigAppEnv>,
  status: RigProblemStatus,
  code: string,
  title: string,
  detail: string,
  extra?: Pick<ProblemDetails, "errors">,
): Response {
  const body: ProblemDetails = {
    type: `https://pool.glyphq.org/problems/${code.replaceAll("_", "-")}`,
    title,
    status,
    detail,
    instance: c.req.path,
    code,
    requestId: c.get("requestId") ?? "",
    ...extra,
  };

  return c.json(body, status, {
    "Content-Type": "application/problem+json",
    "Cache-Control": "no-store",
  });
}

export function authRequired(c: Context<RigAppEnv>): Response {
  return problem(
    c,
    401,
    "auth_required",
    "Authentication required",
    "A browser session cookie is required for this resource.",
  );
}

export function forbidden(c: Context<RigAppEnv>, detail: string): Response {
  return problem(c, 403, "forbidden", "Forbidden", detail);
}

export function notFound(c: Context<RigAppEnv>): Response {
  return problem(c, 404, "not_found", "Not found", "The requested rig does not exist.");
}

export function conflict(c: Context<RigAppEnv>, code: string, detail: string): Response {
  return problem(c, 409, code, "Conflict", detail);
}

export function validationFailed(c: Context<RigAppEnv>, error: z.ZodError): Response {
  return problem(
    c,
    422,
    "validation_failed",
    "Request validation failed",
    "One or more fields are invalid.",
    {
      errors: error.issues.map((issue) => ({
        path: issue.path.length > 0 ? issue.path.join(".") : "(root)",
        code: issue.code,
        message: issue.message,
      })),
    },
  );
}
