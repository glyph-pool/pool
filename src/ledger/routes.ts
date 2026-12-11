import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { auth } from "../auth/index.ts";
import { env } from "../config.ts";
import { db } from "../db/client.ts";
import { authenticateRigToken, type RigIdentity } from "../rigs/index.ts";
import { consumeRateLimit, type RateLimitResult } from "../rigs/rate-limit.ts";
import { rigs } from "../rigs/schema.ts";
import { formatUnits, isValidQubicAddress, LedgerValidationError } from "./money.ts";
import { LedgerError, ledgerIntegrity } from "./posting.ts";
import {
  type AccountingMode,
  approvePayout,
  cancelPayout,
  createPayoutRequest,
  creditConfirmedShares,
  distributeEpoch,
  getEpochWindow,
  getMode,
  getPayout,
  getPayoutDestination,
  importSettlement,
  listAuditEvents,
  listEpochAllocations,
  listPayouts,
  listSettlements,
  listUserAllocations,
  listUserCredits,
  listUserPayouts,
  markPayoutPaid,
  removeIdentityBinding,
  setIdentityBinding,
  setMode,
  setPayoutDestination,
  userBalance,
  userCreditSummary,
  verifyPayoutDestination,
} from "./service.ts";

export interface LedgerAppEnv {
  Variables: { requestId: string };
}

type ProblemStatus = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500;

interface ProblemDetails {
  type: string;
  title: string;
  status: ProblemStatus;
  detail: string;
  instance: string;
  code: string;
  requestId: string;
  errors?: Array<{ path: string; code: string; message: string }>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRUSTED_ORIGINS = new Set(
  [env.WEB_ORIGIN, env.BETTER_AUTH_URL].map((value) => new URL(value).origin),
);

function problem(
  c: Context<LedgerAppEnv>,
  status: ProblemStatus,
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

function authRequired(c: Context<LedgerAppEnv>): Response {
  return problem(
    c,
    401,
    "auth_required",
    "Authentication required",
    "A valid session cookie is required for this resource.",
  );
}

function forbidden(c: Context<LedgerAppEnv>, detail: string): Response {
  return problem(c, 403, "forbidden", "Forbidden", detail);
}

function notFound(
  c: Context<LedgerAppEnv>,
  detail = "The requested resource does not exist.",
): Response {
  return problem(c, 404, "not_found", "Not found", detail);
}

function validationFailed(c: Context<LedgerAppEnv>, error: z.ZodError): Response {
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

function ledgerError(c: Context<LedgerAppEnv>, error: unknown): Response | null {
  if (error instanceof LedgerValidationError) {
    return problem(c, 422, "validation_failed", "Request validation failed", error.message);
  }
  if (error instanceof LedgerError) {
    const status: ProblemStatus =
      error.code === "payout_not_found" ||
      error.code === "user_not_found" ||
      error.code === "rig_not_found" ||
      error.code === "destination_missing"
        ? 404
        : error.code === "insufficient_funds"
          ? 422
          : 409;
    return problem(
      c,
      status,
      error.code,
      status === 404 ? "Not found" : status === 422 ? "Unprocessable request" : "Conflict",
      error.message,
    );
  }
  return null;
}

interface BrowserSession {
  user: { id: string; role: string };
}

async function resolveSession(c: Context<LedgerAppEnv>): Promise<BrowserSession | null> {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  return session ? { user: { id: session.user.id, role: session.user.role ?? "user" } } : null;
}

function isTrustedOrigin(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return TRUSTED_ORIGINS.has(new URL(value).origin);
  } catch {
    return false;
  }
}

function mutationOriginCheck(c: Context<LedgerAppEnv>): Response | null {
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

function rigAuthRequired(c: Context<LedgerAppEnv>): Response {
  c.header("WWW-Authenticate", 'Bearer realm="rig-ledger"');
  return problem(
    c,
    401,
    "auth_required",
    "Authentication required",
    "A valid rig credential is required for this resource.",
  );
}

/** Extract a bearer rig token; cookies and query parameters are never considered. */
function rigBearerToken(c: Context<LedgerAppEnv>): string | null {
  const header = c.req.header("Authorization");
  if (header === undefined) return null;
  const match = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * Read-only rig authentication for the miner payouts surface.
 *
 * The credential is the same opaque rig token the GPP/1 handshake uses; it
 * scopes the response to the owning user and can never mutate ledger state.
 * Unknown, revoked, and banned-account tokens are indistinguishable.
 */
async function rigReadGuard(
  c: Context<LedgerAppEnv>,
): Promise<{ identity: RigIdentity } | { response: Response }> {
  const token = rigBearerToken(c);
  if (token === null) return { response: rigAuthRequired(c) };
  const identity = await authenticateRigToken(token);
  if (identity === null) return { response: rigAuthRequired(c) };
  const rate = await consumeRateLimit(`ledger:rig:${identity.rigId}`, RIG_READ_LIMIT);
  if (!rate.allowed) return { response: rateLimited(c, rate) };
  return { identity };
}

function rateLimited(c: Context<LedgerAppEnv>, result: RateLimitResult): Response {
  c.header("Retry-After", String(result.retryAfterSeconds));
  c.header("RateLimit-Limit", String(result.limit));
  c.header("RateLimit-Remaining", "0");
  c.header("RateLimit-Reset", String(result.retryAfterSeconds));
  return problem(c, 429, "rate_limited", "Too many requests", "Retry later.");
}

async function readJson(c: Context<LedgerAppEnv>): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

const MAX_EPOCH = 2_147_483_647;

function parseEpochParam(c: Context<LedgerAppEnv>, name = "epoch"): number | null {
  const raw = c.req.param(name);
  if (!raw || !/^[0-9]{1,10}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= MAX_EPOCH ? value : null;
}

const modeSchema = z.discriminatedUnion("subjectType", [
  z.object({
    subjectType: z.literal("user"),
    subjectId: z.string().min(1).max(128),
    mode: z.enum(["solo", "pplns"]),
  }),
  z.object({
    subjectType: z.literal("rig"),
    subjectId: z.string().min(1).max(128),
    mode: z.enum(["solo", "pplns"]),
  }),
]);

const userModeSchema = z.object({
  mode: z.enum(["solo", "pplns"]),
  rigId: z.string().min(1).max(128).optional(),
});

const addressSchema = z.object({ address: z.string().trim().min(1).max(80) });

const amountSchema = z
  .union([z.string(), z.number().int()])
  .refine(
    (value) =>
      typeof value === "number"
        ? Number.isSafeInteger(value) && value > 0
        : /^[1-9][0-9]*$/.test(value),
    "amount must be a positive integer string",
  );

const payoutRequestSchema = z.object({ amount: amountSchema });

const bindingSchema = z.object({
  userId: z.string().min(1).max(128),
  rigId: z.string().min(1).max(128).optional(),
});

const settlementSchema = z.object({
  revenueEpoch: z.number().int().min(0).max(MAX_EPOCH),
  workEpoch: z.number().int().min(0).max(MAX_EPOCH),
  scope: z.enum(["identity", "epoch"]),
  identity: z.string().min(1).max(128).optional(),
  amount: amountSchema,
  source: z.string().min(1).max(200),
  reference: z.string().min(1).max(200),
  feeBps: z.number().int().min(0).max(10_000).default(600),
  windowEpochs: z.number().int().min(1).max(64).optional(),
});

const creditSchema = z.object({
  workEpoch: z.number().int().min(0).max(MAX_EPOCH),
  evidence: z.enum(["onchain", "epoch_close"]),
  evidenceRef: z.string().min(1).max(200),
  reconcileUncommitted: z.boolean().optional(),
  shares: z
    .array(
      z.object({
        shareId: z.string().min(1),
        shift: z.number().int().min(0).max(168).optional(),
        onchainTick: z.number().int().min(0).optional(),
        onchainIndex: z.number().int().min(0).optional(),
      }),
    )
    .optional(),
});

const paidSchema = z.object({ txReference: z.string().min(1).max(128) });

function idempotencyKeyFor(c: Context<LedgerAppEnv>): string | null {
  const value = c.req.header("Idempotency-Key")?.trim();
  if (!value || value.length > 100) return null;
  return value;
}

function serializeAmount(value: bigint): string {
  return formatUnits(value);
}

function serializePayout(payout: {
  id: string;
  userId: string;
  amount: bigint;
  address: string;
  status: string;
  txReference: string | null;
  requestedAt: Date;
  approvedAt: Date | null;
  paidAt: Date | null;
  cancelledAt: Date | null;
}) {
  return {
    id: payout.id,
    userId: payout.userId,
    amount: serializeAmount(payout.amount),
    address: payout.address,
    status: payout.status,
    txReference: payout.txReference,
    requestedAt: payout.requestedAt.toISOString(),
    approvedAt: payout.approvedAt?.toISOString() ?? null,
    paidAt: payout.paidAt?.toISOString() ?? null,
    cancelledAt: payout.cancelledAt?.toISOString() ?? null,
  };
}

function serializeAllocation(allocation: {
  userId: string;
  mode: string;
  weight: bigint;
  grossAmount: bigint;
  feeAmount: bigint;
  netAmount: bigint;
}) {
  return {
    userId: allocation.userId,
    mode: allocation.mode,
    weight: serializeAmount(allocation.weight),
    gross: serializeAmount(allocation.grossAmount),
    fee: serializeAmount(allocation.feeAmount),
    net: serializeAmount(allocation.netAmount),
  };
}

/** Minimal payout projection for the rig-scoped read route: no address, no user id. */
function serializeRigPayout(payout: {
  id: string;
  amount: bigint;
  status: string;
  txReference: string | null;
  requestedAt: Date;
  approvedAt: Date | null;
  paidAt: Date | null;
  cancelledAt: Date | null;
}) {
  return {
    id: payout.id,
    amount: serializeAmount(payout.amount),
    status: payout.status,
    txReference: payout.txReference,
    requestedAt: payout.requestedAt.toISOString(),
    approvedAt: payout.approvedAt?.toISOString() ?? null,
    paidAt: payout.paidAt?.toISOString() ?? null,
    cancelledAt: payout.cancelledAt?.toISOString() ?? null,
  };
}

async function rigOwnedBy(rigId: string, userId: string): Promise<boolean> {
  const rows = await db
    .select({ userId: rigs.userId })
    .from(rigs)
    .where(eq(rigs.id, rigId))
    .limit(1);
  return rows[0]?.userId === userId;
}

const PAYOUT_REQUEST_LIMIT = { limit: 10, windowSeconds: 3600 };
const PAYOUT_DESTINATION_LIMIT = { limit: 10, windowSeconds: 3600 };
const RIG_READ_LIMIT = { limit: 120, windowSeconds: 60 };
const ADMIN_MUTATION_LIMIT = { limit: 120, windowSeconds: 60 };

export const ledgerRoutes = new Hono<LedgerAppEnv>();

ledgerRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});

ledgerRoutes.use("*", async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS") {
    const originError = mutationOriginCheck(c);
    if (originError) return originError;
  }
  await next();
});

// ---------------------------------------------------------------- user surface

ledgerRoutes.get("/me/accounting-mode", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const mode = (await getMode("user", session.user.id)) ?? "pplns";
  return c.json({ userId: session.user.id, mode, effectiveMode: mode }, 200);
});

ledgerRoutes.put("/me/accounting-mode", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const parsed = userModeSchema.safeParse(await readJson(c));
  if (!parsed.success) return validationFailed(c, parsed.error);
  try {
    if (parsed.data.rigId) {
      if (!(await rigOwnedBy(parsed.data.rigId, session.user.id))) {
        return forbidden(c, "The rig does not belong to the authenticated user.");
      }
      const result = await setMode(
        {
          subjectType: "rig",
          subjectId: parsed.data.rigId,
          mode: parsed.data.mode as AccountingMode,
        },
        {
          type: "user",
          id: session.user.id,
          ...(c.get("requestId") ? { requestId: c.get("requestId") } : {}),
        },
      );
      return c.json(result, 200);
    }
    const result = await setMode(
      { subjectType: "user", subjectId: session.user.id, mode: parsed.data.mode as AccountingMode },
      {
        type: "user",
        id: session.user.id,
        ...(c.get("requestId") ? { requestId: c.get("requestId") } : {}),
      },
    );
    return c.json(result, 200);
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.get("/me/ledger/balance", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const balance = await userBalance(session.user.id);
  return c.json({
    currency: balance.currency,
    available: serializeAmount(balance.available),
    reserved: serializeAmount(balance.reserved),
    paid: serializeAmount(balance.paid),
  });
});

ledgerRoutes.get("/me/ledger/credits", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const epochParam = c.req.query("epoch");
  const epoch = epochParam === undefined ? undefined : Number(epochParam);
  if (epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch < 0)) {
    return problem(c, 422, "validation_failed", "Request validation failed", "epoch is invalid");
  }
  const limitParam = c.req.query("limit");
  const limit = limitParam === undefined ? 50 : Number(limitParam);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return problem(c, 422, "validation_failed", "Request validation failed", "limit is invalid");
  }
  const summary = epoch === undefined ? null : await userCreditSummary(session.user.id, epoch);
  const credits = await listUserCredits(session.user.id, {
    ...(epoch === undefined ? {} : { workEpoch: epoch }),
    limit,
  });
  return c.json({
    summary: summary === null ? null : { ...summary, weight: serializeAmount(summary.weight) },
    credits: credits.map((credit) => ({
      shareId: credit.shareId,
      identity: credit.identity,
      mode: credit.mode,
      workEpoch: credit.workEpoch,
      providerScore: serializeAmount(credit.providerScore),
      providerShift: credit.providerShift,
      weight: serializeAmount(credit.weight),
      formula: credit.formula,
      weightDetails: credit.weightDetails,
      evidence: credit.evidence,
      onchainTick: credit.onchainTick,
      onchainIndex: credit.onchainIndex,
      createdAt: credit.createdAt.toISOString(),
    })),
  });
});

ledgerRoutes.get("/me/ledger/allocations", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const allocations = await listUserAllocations(session.user.id);
  return c.json({
    allocations: allocations.map((allocation) => ({
      ...serializeAllocation(allocation),
      revenueEpoch: allocation.revenueEpoch,
      workEpoch: allocation.workEpoch,
      ledgerTxnId: allocation.ledgerTxnId,
    })),
  });
});

ledgerRoutes.get("/me/payout-destination", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const destination = await getPayoutDestination(session.user.id);
  return c.json({ destination });
});

ledgerRoutes.put("/me/payout-destination", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const rate = await consumeRateLimit(
    `payout:destination:${session.user.id}`,
    PAYOUT_DESTINATION_LIMIT,
  );
  if (!rate.allowed) return rateLimited(c, rate);
  const parsed = addressSchema.safeParse(await readJson(c));
  if (!parsed.success) return validationFailed(c, parsed.error);
  if (!isValidQubicAddress(parsed.data.address)) {
    return problem(
      c,
      422,
      "invalid_address",
      "Invalid Qubic address",
      "A payout destination must be a 60-character Qubic identity.",
    );
  }
  try {
    const result = await setPayoutDestination(session.user.id, parsed.data.address, {
      type: "user",
      id: session.user.id,
      ...(c.get("requestId") ? { requestId: c.get("requestId") } : {}),
    });
    return c.json({ destination: result }, 200);
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.get("/me/payouts", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const payouts = await listUserPayouts(session.user.id);
  return c.json({ payouts: payouts.map(serializePayout) });
});

ledgerRoutes.post("/me/payouts", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const idempotencyKey = idempotencyKeyFor(c);
  if (!idempotencyKey) {
    return problem(
      c,
      400,
      "idempotency_key_required",
      "Idempotency key required",
      "Send an Idempotency-Key header.",
    );
  }
  const rate = await consumeRateLimit(`payout:request:${session.user.id}`, PAYOUT_REQUEST_LIMIT);
  if (!rate.allowed) return rateLimited(c, rate);
  const parsed = payoutRequestSchema.safeParse(await readJson(c));
  if (!parsed.success) return validationFailed(c, parsed.error);
  try {
    const result = await createPayoutRequest({
      userId: session.user.id,
      amount:
        typeof parsed.data.amount === "number" ? BigInt(parsed.data.amount) : parsed.data.amount,
      idempotencyKey,
      actor: {
        type: "user",
        id: session.user.id,
        ...(c.get("requestId") ? { requestId: c.get("requestId") } : {}),
      },
    });
    return c.json({ payout: serializePayout(result.payout) }, result.created ? 201 : 200);
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.post("/me/payouts/:id/cancel", async (c) => {
  const session = await resolveSession(c);
  if (!session) return authRequired(c);
  const id = c.req.param("id");
  if (!id || !UUID_PATTERN.test(id)) return notFound(c);
  const payout = await getPayout(id);
  if (!payout || payout.userId !== session.user.id) return notFound(c);
  try {
    const cancelled = await cancelPayout(id, {
      type: "user",
      id: session.user.id,
      ...(c.get("requestId") ? { requestId: c.get("requestId") } : {}),
    });
    return c.json({ payout: serializePayout(cancelled) }, 200);
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

// ------------------------------------------------------- rig read-only surface
//
// The miner has no browser session. These routes are the only HTTP ledger
// surface a rig credential can reach: GET-only, scoped to the owning user,
// rate-limited per rig, and minimal (no destination address, no user id).

ledgerRoutes.get("/rig/ledger/balance", async (c) => {
  const guard = await rigReadGuard(c);
  if ("response" in guard) return guard.response;
  const balance = await userBalance(guard.identity.userId);
  return c.json({
    currency: balance.currency,
    available: serializeAmount(balance.available),
    reserved: serializeAmount(balance.reserved),
    paid: serializeAmount(balance.paid),
  });
});

ledgerRoutes.get("/rig/ledger/credits", async (c) => {
  const guard = await rigReadGuard(c);
  if ("response" in guard) return guard.response;
  const epochParam = c.req.query("epoch");
  const epoch = epochParam === undefined ? undefined : Number(epochParam);
  if (epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > MAX_EPOCH)) {
    return problem(c, 422, "validation_failed", "Request validation failed", "epoch is invalid");
  }
  const limitParam = c.req.query("limit");
  const limit = limitParam === undefined ? 50 : Number(limitParam);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return problem(c, 422, "validation_failed", "Request validation failed", "limit is invalid");
  }
  const summary =
    epoch === undefined ? null : await userCreditSummary(guard.identity.userId, epoch);
  const credits = await listUserCredits(guard.identity.userId, {
    ...(epoch === undefined ? {} : { workEpoch: epoch }),
    limit,
  });
  return c.json({
    summary:
      summary === null
        ? null
        : {
            workEpoch: summary.workEpoch,
            shares: summary.shares,
            weight: serializeAmount(summary.weight),
          },
    credits: credits.map((credit) => ({
      shareId: credit.shareId,
      mode: credit.mode,
      workEpoch: credit.workEpoch,
      providerScore: serializeAmount(credit.providerScore),
      providerShift: credit.providerShift,
      weight: serializeAmount(credit.weight),
      evidence: credit.evidence,
      createdAt: credit.createdAt.toISOString(),
    })),
  });
});

ledgerRoutes.get("/rig/ledger/payouts", async (c) => {
  const guard = await rigReadGuard(c);
  if ("response" in guard) return guard.response;
  const payouts = await listUserPayouts(guard.identity.userId);
  return c.json({ payouts: payouts.map(serializeRigPayout) });
});

// --------------------------------------------------------------- admin surface

function requireAdmin(c: Context<LedgerAppEnv>, session: BrowserSession): Response | null {
  if (session.user.role !== "admin") {
    return forbidden(c, "An admin role is required for this resource.");
  }
  return null;
}

async function adminGuard(
  c: Context<LedgerAppEnv>,
): Promise<{ session: BrowserSession } | { response: Response }> {
  const session = await resolveSession(c);
  if (!session) return { response: authRequired(c) };
  const denied = requireAdmin(c, session);
  if (denied) return { response: denied };
  const rate = await consumeRateLimit(`ledger:admin:${session.user.id}`, ADMIN_MUTATION_LIMIT);
  if (!rate.allowed) return { response: rateLimited(c, rate) };
  return { session };
}

ledgerRoutes.put("/admin/accounting/modes", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const parsed = modeSchema.safeParse(await readJson(c));
  if (!parsed.success) return validationFailed(c, parsed.error);
  try {
    const result = await setMode(
      {
        subjectType: parsed.data.subjectType,
        subjectId: parsed.data.subjectId,
        mode: parsed.data.mode,
      },
      { type: "admin", id: guard.session.user.id },
    );
    return c.json(result, 200);
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.put("/admin/accounting/identities/:identity/binding", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const identity = c.req.param("identity");
  if (!identity) return notFound(c);
  const parsed = bindingSchema.safeParse(await readJson(c));
  if (!parsed.success) return validationFailed(c, parsed.error);
  try {
    const result = await setIdentityBinding(
      {
        identity,
        userId: parsed.data.userId,
        ...(parsed.data.rigId === undefined ? {} : { rigId: parsed.data.rigId }),
      },
      { type: "admin", id: guard.session.user.id },
    );
    return c.json({ binding: result }, 200);
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.delete("/admin/accounting/identities/:identity/binding", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const identity = c.req.param("identity");
  if (!identity) return notFound(c);
  await removeIdentityBinding(identity, { type: "admin", id: guard.session.user.id });
  return c.body(null, 204);
});

ledgerRoutes.post("/admin/accounting/credits", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const parsed = creditSchema.safeParse(await readJson(c));
  if (!parsed.success) return validationFailed(c, parsed.error);
  try {
    const result = await creditConfirmedShares(
      {
        workEpoch: parsed.data.workEpoch,
        evidence: parsed.data.evidence,
        evidenceRef: parsed.data.evidenceRef,
        ...(parsed.data.reconcileUncommitted === undefined
          ? {}
          : { reconcileUncommitted: parsed.data.reconcileUncommitted }),
        ...(parsed.data.shares === undefined ? {} : { shares: parsed.data.shares }),
      },
      { type: "admin", id: guard.session.user.id },
    );
    return c.json({ batch: result }, 201);
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.post("/admin/accounting/settlements", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const parsed = settlementSchema.safeParse(await readJson(c));
  if (!parsed.success) return validationFailed(c, parsed.error);
  try {
    const settlement = await importSettlement(
      {
        revenueEpoch: parsed.data.revenueEpoch,
        workEpoch: parsed.data.workEpoch,
        scope: parsed.data.scope,
        ...(parsed.data.identity === undefined ? {} : { identity: parsed.data.identity }),
        amount:
          typeof parsed.data.amount === "number" ? BigInt(parsed.data.amount) : parsed.data.amount,
        source: parsed.data.source,
        reference: parsed.data.reference,
        ...(parsed.data.feeBps === undefined ? {} : { feeBps: parsed.data.feeBps }),
        ...(parsed.data.windowEpochs === undefined
          ? {}
          : { windowEpochs: parsed.data.windowEpochs }),
      },
      { type: "admin", id: guard.session.user.id },
    );
    return c.json(
      {
        settlement: {
          ...settlement,
          amount: serializeAmount(settlement.amount),
        },
      },
      201,
    );
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.post("/admin/accounting/epochs/:epoch/distribute", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const epoch = parseEpochParam(c);
  if (epoch === null) return notFound(c);
  try {
    const result = await distributeEpoch(epoch, { type: "admin", id: guard.session.user.id });
    return c.json({
      revenueEpoch: result.revenueEpoch,
      workEpoch: result.workEpoch,
      gross: serializeAmount(result.gross),
      fee: serializeAmount(result.fee),
      net: serializeAmount(result.net),
      unallocated: serializeAmount(result.unallocated),
      weightsHash: result.weightsHash,
      ledgerTxnId: result.ledgerTxnId,
      allocations: result.allocations.map(serializeAllocation),
    });
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.get("/admin/accounting/epochs/:epoch", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const epoch = parseEpochParam(c);
  if (epoch === null) return notFound(c);
  const [window, settlements, allocations] = await Promise.all([
    getEpochWindow(epoch),
    listSettlements(epoch),
    listEpochAllocations(epoch),
  ]);
  if (!window) return notFound(c, "The revenue epoch has no accounting window.");
  return c.json({
    window: {
      revenueEpoch: window.revenueEpoch,
      workEpoch: window.workEpoch,
      windowEpochs: window.windowEpochs,
      feeBps: window.feeBps,
      status: window.status,
      weightsHash: window.weightsHash,
      settledAt: window.settledAt?.toISOString() ?? null,
    },
    settlements: settlements.map((settlement) => ({
      ...settlement,
      amount: serializeAmount(settlement.amount),
    })),
    allocations: allocations.map(serializeAllocation),
  });
});

ledgerRoutes.get("/admin/accounting/integrity", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const report = await ledgerIntegrity();
  return c.json(report, report.unbalanced.length === 0 && report.duplicateKeys === 0 ? 200 : 409);
});

ledgerRoutes.get("/admin/accounting/audit", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const action = c.req.query("action");
  const limitParam = c.req.query("limit");
  const limit = limitParam === undefined ? 100 : Number(limitParam);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return problem(c, 422, "validation_failed", "Request validation failed", "limit is invalid");
  }
  const events = await listAuditEvents({
    limit,
    ...(action ? { action } : {}),
  });
  return c.json({
    events: events.map((event) => ({
      id: event.id,
      actorType: event.actorType,
      actorId: event.actorId,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      requestId: event.requestId,
      metadata: event.metadata,
      createdAt: event.createdAt.toISOString(),
    })),
  });
});

ledgerRoutes.get("/admin/payouts", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const status = c.req.query("status");
  const limitParam = c.req.query("limit");
  const limit = limitParam === undefined ? 100 : Number(limitParam);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return problem(c, 422, "validation_failed", "Request validation failed", "limit is invalid");
  }
  const payouts = await listPayouts({ ...(status ? { status } : {}), limit });
  return c.json({ payouts: payouts.map(serializePayout) });
});

ledgerRoutes.get("/admin/payouts/:id", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const id = c.req.param("id");
  if (!id || !UUID_PATTERN.test(id)) return notFound(c);
  const payout = await getPayout(id);
  return payout ? c.json({ payout: serializePayout(payout) }) : notFound(c);
});

ledgerRoutes.post("/admin/payouts/:id/approve", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const id = c.req.param("id");
  if (!id || !UUID_PATTERN.test(id)) return notFound(c);
  try {
    return c.json({
      payout: serializePayout(
        await approvePayout(id, { type: "admin", id: guard.session.user.id }),
      ),
    });
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.post("/admin/payouts/:id/paid", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const id = c.req.param("id");
  if (!id || !UUID_PATTERN.test(id)) return notFound(c);
  const parsed = paidSchema.safeParse(await readJson(c));
  if (!parsed.success) return validationFailed(c, parsed.error);
  try {
    return c.json({
      payout: serializePayout(
        await markPayoutPaid(id, parsed.data.txReference, {
          type: "admin",
          id: guard.session.user.id,
        }),
      ),
    });
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.post("/admin/payouts/:id/cancel", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const id = c.req.param("id");
  if (!id || !UUID_PATTERN.test(id)) return notFound(c);
  try {
    return c.json({
      payout: serializePayout(await cancelPayout(id, { type: "admin", id: guard.session.user.id })),
    });
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});

ledgerRoutes.post("/admin/payout-destinations/:userId/verify", async (c) => {
  const guard = await adminGuard(c);
  if ("response" in guard) return guard.response;
  const userId = c.req.param("userId");
  if (!userId) return notFound(c);
  try {
    return c.json({
      destination: await verifyPayoutDestination(userId, {
        type: "admin",
        id: guard.session.user.id,
      }),
    });
  } catch (error) {
    const mapped = ledgerError(c, error);
    if (mapped) return mapped;
    throw error;
  }
});
