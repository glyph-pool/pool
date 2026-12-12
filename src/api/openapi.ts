import packageJson from "../../package.json" with { type: "json" };

/**
 * OpenAPI 3.1 description of the HTTP surface the pool actually serves.
 *
 * The WebSocket upgrade (`/gpp/v1`, alias `/v1/ws`) is not an OpenAPI path;
 * its contract lives in `docs/PROTOCOL.md`. `GET /metrics` is documented as an
 * internal scrape endpoint: it answers 404 unless `METRICS_TOKEN` is set.
 */

const problemRef = { $ref: "#/components/schemas/Problem" } as const;

function problemResponse(description: string) {
  return {
    description,
    content: { "application/problem+json": { schema: problemRef } },
  };
}

function jsonResponse(description: string, schema: object) {
  return {
    description,
    content: { "application/json": { schema } },
  };
}

const noContent = { description: "No content" };
const unauthorized = problemResponse("Missing or expired credential.");
const forbidden = problemResponse("Authenticated but not allowed.");
const notFound = problemResponse("Resource does not exist or is not visible.");
const validation = problemResponse("Request validation failed.");
const conflict = problemResponse("State conflict.");
const rateLimited = problemResponse("Rate limit exceeded; see Retry-After.");

const sessionSecurity = [{ browserSession: [] }] as const;
const rigSecurity = [{ rigToken: [] }] as const;
const adminSecurity = [{ browserSession: [] }] as const;

const idParameter = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
} as const;

const epochQuery = {
  name: "epoch",
  in: "query",
  required: false,
  schema: { type: "integer", minimum: 0 },
} as const;

const limitQuery = (maximum?: number) => ({
  name: "limit",
  in: "query",
  required: false,
  schema: {
    type: "integer",
    minimum: 1,
    ...(maximum === undefined ? {} : { maximum }),
    default: 100,
  },
});

const errorResponses = {
  "401": unauthorized,
  "403": forbidden,
  "409": conflict,
  "422": validation,
  "429": rateLimited,
  "500": problemResponse("Unexpected failure; use requestId in support."),
} as const;

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Glyph Pool API",
    version: packageJson.version,
    description:
      "HTTP API for the Glyph Pool service. JSON is UTF-8 with camelCase keys; timestamps are " +
      "ISO 8601 UTC. Errors use RFC 9457 `application/problem+json`. The GPP/1 WebSocket " +
      "(`/gpp/v1`, alias `/v1/ws`) is documented in docs/PROTOCOL.md, not here; better-auth " +
      "plugin internals are represented by the routes the web uses.",
    license: { name: "Apache-2.0", identifier: "Apache-2.0" },
  },
  servers: [
    { url: "https://api.pool.glyphq.org", description: "Production API" },
    { url: "http://localhost:4000", description: "Local development" },
  ],
  tags: [
    { name: "Public", description: "No authentication and no user-specific data." },
    { name: "Auth", description: "better-auth endpoints mounted at /api/auth/*." },
    { name: "Account", description: "Session-cookie account routes." },
    { name: "Rigs", description: "Rig credentials managed from the browser." },
    { name: "Ledger", description: "Double-entry balances, credits and payouts." },
    { name: "Admin", description: "Admin role required." },
    { name: "Mining", description: "Tasks and mining state." },
    { name: "Operations", description: "Health, readiness and internal metrics." },
  ],
  paths: {
    "/healthz": {
      get: {
        tags: ["Operations"],
        summary: "Process liveness",
        description: "Never checks dependencies. Returns 200 while the process is alive.",
        responses: {
          "200": jsonResponse("Process is alive.", {
            type: "object",
            required: ["status"],
            properties: { status: { type: "string", const: "ok" } },
          }),
        },
      },
    },
    "/readyz": {
      get: {
        tags: ["Operations"],
        summary: "Readiness gate",
        description:
          "200 only when Postgres is reachable, the committed Drizzle journal is applied " +
          "exactly, and Redis (when configured) responds.",
        responses: {
          "200": jsonResponse("Ready.", { $ref: "#/components/schemas/Readiness" }),
          "503": jsonResponse("Not ready.", { $ref: "#/components/schemas/Readiness" }),
        },
      },
    },
    "/metrics": {
      get: {
        tags: ["Operations"],
        summary: "Prometheus scrape (internal)",
        description:
          "Requires `Authorization: Bearer $METRICS_TOKEN`. An unset token or bad bearer " +
          "returns the same 404 as an unknown route. The web tier never proxies this path.",
        security: [{ metricsBearer: [] }],
        responses: {
          "200": {
            description: "Prometheus text exposition.",
            content: {
              "text/plain": { schema: { type: "string" } },
            },
          },
          "404": notFound,
        },
      },
    },
    "/openapi.json": {
      get: {
        tags: ["Operations"],
        summary: "This document",
        responses: {
          "200": jsonResponse("OpenAPI 3.1 document.", { type: "object" }),
        },
      },
    },
    "/v1/public/status": {
      get: {
        tags: ["Public"],
        summary: "Public service and mining status",
        description:
          "Component configuration/observation only. Never includes provider URLs, reasons, " +
          "tokens or user data.",
        responses: {
          "200": jsonResponse("Service status.", { $ref: "#/components/schemas/PublicStatus" }),
        },
      },
    },
    "/v1/public/stats": {
      get: {
        tags: ["Public"],
        summary: "Public pool statistics",
        description:
          "Current persisted epoch and mining counts plus registered profile and rig totals. " +
          "Hashrate and live workers are not persisted and are omitted rather than estimated. " +
          "Network fields are omitted when the optional Glyph API is unavailable.",
        responses: {
          "200": jsonResponse("Pool statistics.", { $ref: "#/components/schemas/PublicStats" }),
          "500": problemResponse("Unexpected failure; use requestId in support."),
        },
      },
    },
    "/api/auth/sign-up/email": {
      post: {
        tags: ["Auth"],
        summary: "Create an account",
        description:
          "Username-first signup; the pool derives a synthetic email server-side. " +
          "Turnstile-protected where configured.",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/AuthSignUp" } },
          },
        },
        responses: {
          "200": jsonResponse("Account created; better-auth envelope.", { type: "object" }),
          "422": validation,
          "429": rateLimited,
        },
      },
    },
    "/api/auth/sign-in/username": {
      post: {
        tags: ["Auth"],
        summary: "Sign in with username and password",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/AuthSignIn" } },
          },
        },
        responses: {
          "200": jsonResponse("Session cookie set; better-auth envelope.", { type: "object" }),
          "401": unauthorized,
          "429": rateLimited,
        },
      },
    },
    "/api/auth/sign-out": {
      post: {
        tags: ["Auth"],
        summary: "Revoke the current session",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Session revoked.", { type: "object" }),
          "401": unauthorized,
        },
      },
    },
    "/api/auth/get-session": {
      get: {
        tags: ["Auth"],
        summary: "Validate the session cookie",
        responses: {
          "200": jsonResponse("better-auth session envelope, or null.", {
            type: ["object", "null"],
          }),
        },
      },
    },
    "/api/auth/is-username-available": {
      post: {
        tags: ["Auth"],
        summary: "Username availability check",
        description: "Rate limited per IP.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["username"],
                properties: { username: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "200": jsonResponse("Availability result.", { type: "object" }),
          "429": rateLimited,
        },
      },
    },
    "/api/auth/change-password": {
      post: {
        tags: ["Auth"],
        summary: "Change the authenticated account password",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Password changed.", { type: "object" }),
          "401": unauthorized,
        },
      },
    },
    "/api/auth/list-sessions": {
      get: {
        tags: ["Auth"],
        summary: "List own sessions",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Session list.", { type: "array", items: { type: "object" } }),
          "401": unauthorized,
        },
      },
    },
    "/api/auth/revoke-session": {
      post: {
        tags: ["Auth"],
        summary: "Revoke one own session",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Session revoked.", { type: "object" }),
          "401": unauthorized,
        },
      },
    },
    "/v1/me": {
      get: {
        tags: ["Account"],
        summary: "Current session user",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Session user.", {
            $ref: "#/components/schemas/SessionUserEnvelope",
          }),
          "401": unauthorized,
        },
      },
    },
    "/v1/me/overview": {
      get: {
        tags: ["Account"],
        summary: "Account overview",
        description:
          "Persisted account state only: user, oldest linked miner profile, profile count, " +
          "session expiry and the public pool projection.",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Account overview.", { $ref: "#/components/schemas/MeOverview" }),
          "401": unauthorized,
        },
      },
    },
    "/v1/rigs": {
      get: {
        tags: ["Rigs"],
        summary: "List the caller's rigs",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Rigs.", { $ref: "#/components/schemas/RigList" }),
          "401": unauthorized,
        },
      },
      post: {
        tags: ["Rigs"],
        summary: "Create a rig and return its credential once",
        description: "Rate limited to 10 per hour per user.",
        security: sessionSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/RigName" } } },
        },
        responses: {
          "201": jsonResponse("Rig and one-time token.", {
            $ref: "#/components/schemas/RigCreated",
          }),
          "401": unauthorized,
          "422": validation,
          "429": rateLimited,
        },
      },
    },
    "/v1/rigs/{id}": {
      parameters: [idParameter],
      patch: {
        tags: ["Rigs"],
        summary: "Rename a rig",
        security: sessionSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/RigName" } } },
        },
        responses: {
          "200": jsonResponse("Updated rig.", { $ref: "#/components/schemas/RigEnvelope" }),
          "401": unauthorized,
          "404": notFound,
          "409": conflict,
          "422": validation,
        },
      },
      delete: {
        tags: ["Rigs"],
        summary: "Revoke a rig",
        security: sessionSecurity,
        responses: {
          "204": noContent,
          "401": unauthorized,
          "404": notFound,
          "409": conflict,
        },
      },
    },
    "/v1/rigs/{id}/rotate": {
      parameters: [idParameter],
      post: {
        tags: ["Rigs"],
        summary: "Rotate a rig credential",
        description: "Rate limited to 20 per hour per user. The old token stops working.",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Rig and one-time token.", {
            $ref: "#/components/schemas/RigCreated",
          }),
          "401": unauthorized,
          "404": notFound,
          "409": conflict,
          "429": rateLimited,
        },
      },
    },
    "/v1/rig/ledger/balance": {
      get: {
        tags: ["Ledger"],
        summary: "Rig-scoped balance",
        description:
          "Bearer rig token (`gpr_...`). Read-only, scoped to the rig's owning user and rate " +
          "limited per rig. No destination or mutation endpoints exist on this surface.",
        security: rigSecurity,
        responses: {
          "200": jsonResponse("Balances in QU.", { $ref: "#/components/schemas/Balance" }),
          "401": unauthorized,
          "429": rateLimited,
        },
      },
    },
    "/v1/rig/ledger/credits": {
      get: {
        tags: ["Ledger"],
        summary: "Rig-scoped confirmed credits",
        description:
          "Read-only credits for the rig's owning user; no user id or identity is returned.",
        security: rigSecurity,
        parameters: [epochQuery, limitQuery()],
        responses: {
          "200": jsonResponse("Credits.", { $ref: "#/components/schemas/RigCredits" }),
          "401": unauthorized,
          "422": validation,
          "429": rateLimited,
        },
      },
    },
    "/v1/rig/ledger/payouts": {
      get: {
        tags: ["Ledger"],
        summary: "Rig-scoped payout history",
        description: "Payout state without the destination address or user id.",
        security: rigSecurity,
        responses: {
          "200": jsonResponse("Payouts.", { $ref: "#/components/schemas/RigPayouts" }),
          "401": unauthorized,
          "429": rateLimited,
        },
      },
    },
    "/v1/me/accounting-mode": {
      get: {
        tags: ["Ledger"],
        summary: "Effective accounting mode",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Mode.", { $ref: "#/components/schemas/AccountingMode" }),
          "401": unauthorized,
        },
      },
      put: {
        tags: ["Ledger"],
        summary: "Set the user or rig accounting mode",
        security: sessionSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/UserMode" } } },
        },
        responses: {
          "200": jsonResponse("Mode set.", { $ref: "#/components/schemas/ModeSet" }),
          "401": unauthorized,
          "403": forbidden,
          "422": validation,
        },
      },
    },
    "/v1/me/ledger/balance": {
      get: {
        tags: ["Ledger"],
        summary: "Derived balances",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Balances in QU.", { $ref: "#/components/schemas/Balance" }),
          "401": unauthorized,
        },
      },
    },
    "/v1/me/ledger/credits": {
      get: {
        tags: ["Ledger"],
        summary: "Confirmed credits",
        security: sessionSecurity,
        parameters: [epochQuery, limitQuery()],
        responses: {
          "200": jsonResponse("Credits.", { $ref: "#/components/schemas/Credits" }),
          "401": unauthorized,
          "422": validation,
        },
      },
    },
    "/v1/me/ledger/allocations": {
      get: {
        tags: ["Ledger"],
        summary: "Per-epoch revenue allocations",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Allocations.", { $ref: "#/components/schemas/Allocations" }),
          "401": unauthorized,
        },
      },
    },
    "/v1/me/payout-destination": {
      get: {
        tags: ["Ledger"],
        summary: "Stored payout destination",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Destination.", { $ref: "#/components/schemas/Destination" }),
          "401": unauthorized,
        },
      },
      put: {
        tags: ["Ledger"],
        summary: "Set a 60-character Qubic payout identity",
        description: "Rate limited to 10 per hour per user.",
        security: sessionSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Address" } } },
        },
        responses: {
          "200": jsonResponse("Destination.", { $ref: "#/components/schemas/Destination" }),
          "401": unauthorized,
          "422": validation,
          "429": rateLimited,
        },
      },
    },
    "/v1/me/payouts": {
      get: {
        tags: ["Ledger"],
        summary: "Payout requests and state",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Payouts.", { $ref: "#/components/schemas/Payouts" }),
          "401": unauthorized,
        },
      },
      post: {
        tags: ["Ledger"],
        summary: "Request a payout",
        description: "Requires `Idempotency-Key`. Rate limited to 10 per hour per user.",
        security: sessionSecurity,
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string", maxLength: 100 },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/PayoutRequest" } },
          },
        },
        responses: {
          "200": jsonResponse("Replayed payout.", { $ref: "#/components/schemas/PayoutEnvelope" }),
          "201": jsonResponse("Payout requested.", { $ref: "#/components/schemas/PayoutEnvelope" }),
          "401": unauthorized,
          "409": conflict,
          "422": validation,
          "429": rateLimited,
        },
      },
    },
    "/v1/me/payouts/{id}/cancel": {
      parameters: [idParameter],
      post: {
        tags: ["Ledger"],
        summary: "Cancel an unpaid payout",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Cancelled payout.", { $ref: "#/components/schemas/PayoutEnvelope" }),
          "401": unauthorized,
          "404": notFound,
          "409": conflict,
        },
      },
    },
    "/v1/admin/overview": {
      get: {
        tags: ["Admin"],
        summary: "Admin system overview",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Overview.", { $ref: "#/components/schemas/AdminOverview" }),
          "401": unauthorized,
          "403": forbidden,
        },
      },
    },
    "/v1/admin/status": {
      get: {
        tags: ["Admin"],
        summary: "Operator status snapshot with per-rig share diagnostics",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Operator status.", { $ref: "#/components/schemas/AdminStatus" }),
          "401": unauthorized,
          "403": forbidden,
        },
      },
    },
    "/v1/admin/mining/overview": {
      get: {
        tags: ["Admin", "Mining"],
        summary: "Mining overview for one epoch",
        security: adminSecurity,
        parameters: [epochQuery],
        responses: {
          "200": jsonResponse("Mining overview.", {
            $ref: "#/components/schemas/AdminMiningOverview",
          }),
          "400": validation,
          "401": unauthorized,
          "403": forbidden,
        },
      },
    },
    "/v1/admin/accounting/modes": {
      put: {
        tags: ["Admin", "Ledger"],
        summary: "Set accounting mode for a user or rig",
        security: adminSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/AdminMode" } } },
        },
        responses: {
          "200": jsonResponse("Mode set.", { $ref: "#/components/schemas/ModeSet" }),
          ...errorResponses,
        },
      },
    },
    "/v1/admin/accounting/identities/{identity}/binding": {
      parameters: [{ name: "identity", in: "path", required: true, schema: { type: "string" } }],
      put: {
        tags: ["Admin", "Ledger"],
        summary: "Bind a mining identity to a user",
        security: adminSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Binding" } } },
        },
        responses: {
          "200": jsonResponse("Binding.", { type: "object" }),
          ...errorResponses,
        },
      },
      delete: {
        tags: ["Admin", "Ledger"],
        summary: "Remove an identity binding",
        security: adminSecurity,
        responses: { "204": noContent, ...errorResponses },
      },
    },
    "/v1/admin/accounting/credits": {
      post: {
        tags: ["Admin", "Ledger"],
        summary: "Credit confirmed shares for a work epoch",
        security: adminSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/CreditBatch" } } },
        },
        responses: {
          "201": jsonResponse("Credit batch.", { type: "object" }),
          ...errorResponses,
        },
      },
    },
    "/v1/admin/accounting/settlements": {
      post: {
        tags: ["Admin", "Ledger"],
        summary: "Import an external revenue statement",
        security: adminSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Settlement" } } },
        },
        responses: {
          "201": jsonResponse("Settlement.", { type: "object" }),
          ...errorResponses,
        },
      },
    },
    "/v1/admin/accounting/epochs/{epoch}/distribute": {
      parameters: [
        {
          name: "epoch",
          in: "path",
          required: true,
          schema: { type: "integer", minimum: 0, maximum: 2147483647 },
        },
      ],
      post: {
        tags: ["Admin", "Ledger"],
        summary: "Distribute a settled revenue epoch",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Distribution result.", { type: "object" }),
          ...errorResponses,
        },
      },
    },
    "/v1/admin/accounting/epochs/{epoch}": {
      parameters: [
        {
          name: "epoch",
          in: "path",
          required: true,
          schema: { type: "integer", minimum: 0, maximum: 2147483647 },
        },
      ],
      get: {
        tags: ["Admin", "Ledger"],
        summary: "Accounting window, settlements and allocations",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Epoch accounting.", { type: "object" }),
          ...errorResponses,
        },
      },
    },
    "/v1/admin/accounting/integrity": {
      get: {
        tags: ["Admin", "Ledger"],
        summary: "Recompute transaction totals",
        description: "Returns 409 when the ledger is unbalanced or has duplicate keys.",
        security: adminSecurity,
        responses: {
          ...errorResponses,
          "200": jsonResponse("Integrity report.", { $ref: "#/components/schemas/Integrity" }),
          "409": jsonResponse("Imbalance or duplicates.", {
            $ref: "#/components/schemas/Integrity",
          }),
        },
      },
    },
    "/v1/admin/accounting/audit": {
      get: {
        tags: ["Admin", "Ledger"],
        summary: "Ledger audit events",
        security: adminSecurity,
        parameters: [
          { name: "action", in: "query", required: false, schema: { type: "string" } },
          {
            name: "limit",
            in: "query",
            required: false,
            schema: { type: "integer", minimum: 1, default: 100 },
          },
        ],
        responses: {
          "200": jsonResponse("Audit events.", { type: "object" }),
          ...errorResponses,
        },
      },
    },
    "/v1/admin/payouts": {
      get: {
        tags: ["Admin", "Ledger"],
        summary: "Payout requests",
        security: adminSecurity,
        parameters: [
          { name: "status", in: "query", required: false, schema: { type: "string" } },
          {
            name: "limit",
            in: "query",
            required: false,
            schema: { type: "integer", minimum: 1, default: 100 },
          },
        ],
        responses: {
          "200": jsonResponse("Payouts.", { $ref: "#/components/schemas/Payouts" }),
          ...errorResponses,
        },
      },
    },
    "/v1/admin/payouts/{id}": {
      parameters: [idParameter],
      get: {
        tags: ["Admin", "Ledger"],
        summary: "One payout",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Payout.", { $ref: "#/components/schemas/PayoutEnvelope" }),
          "401": unauthorized,
          "403": forbidden,
          "404": notFound,
        },
      },
    },
    "/v1/admin/payouts/{id}/approve": {
      parameters: [idParameter],
      post: {
        tags: ["Admin", "Ledger"],
        summary: "Approve a requested payout",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Approved payout.", { $ref: "#/components/schemas/PayoutEnvelope" }),
          ...errorResponses,
          "401": unauthorized,
          "403": forbidden,
          "404": notFound,
        },
      },
    },
    "/v1/admin/payouts/{id}/paid": {
      parameters: [idParameter],
      post: {
        tags: ["Admin", "Ledger"],
        summary: "Record an external transfer and mark paid",
        security: adminSecurity,
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/PaidPayout" } } },
        },
        responses: {
          "200": jsonResponse("Paid payout.", { $ref: "#/components/schemas/PayoutEnvelope" }),
          ...errorResponses,
          "401": unauthorized,
          "403": forbidden,
          "404": notFound,
        },
      },
    },
    "/v1/admin/payouts/{id}/cancel": {
      parameters: [idParameter],
      post: {
        tags: ["Admin", "Ledger"],
        summary: "Cancel a payout that has not been paid",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Cancelled payout.", { $ref: "#/components/schemas/PayoutEnvelope" }),
          ...errorResponses,
          "401": unauthorized,
          "403": forbidden,
          "404": notFound,
        },
      },
    },
    "/v1/admin/payout-destinations/{userId}/verify": {
      parameters: [{ name: "userId", in: "path", required: true, schema: { type: "string" } }],
      post: {
        tags: ["Admin", "Ledger"],
        summary: "Verify and record a user's payout destination",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Destination.", { $ref: "#/components/schemas/Destination" }),
          ...errorResponses,
        },
      },
    },
    "/v1/tasks/{hash}": {
      parameters: [
        {
          name: "hash",
          in: "path",
          required: true,
          schema: { type: "string", pattern: "^[a-f0-9]{64}$" },
        },
      ],
      get: {
        tags: ["Mining"],
        summary: "Fetch an immutable task artifact",
        description: "Content is verified against its SHA-256 on every read.",
        responses: {
          "200": {
            description: "glyph-task-v1 bundle.",
            content: {
              "application/octet-stream": { schema: { type: "string", format: "binary" } },
            },
          },
          "404": notFound,
        },
      },
      head: {
        tags: ["Mining"],
        summary: "Task artifact metadata",
        responses: {
          "200": { description: "Artifact headers; no body." },
          "404": notFound,
        },
      },
    },
  },
  components: {
    securitySchemes: {
      browserSession: {
        type: "apiKey",
        in: "cookie",
        name: "better-auth.session_token",
        description: "HttpOnly same-origin session cookie issued by better-auth.",
      },
      rigToken: {
        type: "http",
        scheme: "bearer",
        description: "Opaque rig credential (`gpr_...`).",
      },
      metricsBearer: {
        type: "http",
        scheme: "bearer",
        description: "METRICS_TOKEN for the internal scrape endpoint.",
      },
    },
    schemas: {
      Problem: {
        type: "object",
        required: ["type", "title", "status", "detail", "instance", "code", "requestId"],
        properties: {
          type: { type: "string", format: "uri" },
          title: { type: "string" },
          status: { type: "integer" },
          detail: { type: "string" },
          instance: { type: "string" },
          code: { type: "string" },
          requestId: { type: "string" },
          errors: {
            type: "array",
            items: {
              type: "object",
              required: ["path", "code", "message"],
              properties: {
                path: { type: "string" },
                code: { type: "string" },
                message: { type: "string" },
              },
            },
          },
        },
      },
      Readiness: {
        type: "object",
        required: ["ready", "checks"],
        properties: {
          ready: { type: "boolean" },
          checks: {
            type: "object",
            required: ["database", "migrations", "redis"],
            properties: {
              database: { type: "string", enum: ["ok", "failed"] },
              migrations: { type: "string", enum: ["ok", "failed", "skipped"] },
              redis: { type: "string", enum: ["ok", "failed", "not_configured"] },
            },
          },
        },
      },
      MiningStatus: {
        type: "object",
        required: ["mode", "provider", "scorer", "gateway"],
        properties: {
          mode: { type: "string", enum: ["active", "degraded", "stopped"] },
          provider: { type: "string", enum: ["disabled", "running", "stopped"] },
          scorer: { type: "string", enum: ["disabled", "unknown", "ready", "unavailable"] },
          gateway: { type: "string", enum: ["mounted", "unmounted"] },
        },
      },
      PublicStatus: {
        type: "object",
        required: ["status", "service", "version", "environment", "mining"],
        properties: {
          status: { type: "string", const: "ok" },
          service: { type: "string" },
          version: { type: "string" },
          environment: { type: "string", enum: ["development", "test", "production"] },
          mining: { $ref: "#/components/schemas/MiningStatus" },
        },
      },
      PublicStats: {
        type: "object",
        required: [
          "status",
          "service",
          "version",
          "environment",
          "mining",
          "epoch",
          "jobs",
          "shares",
          "qualifiedIdentities",
          "revenue",
          "miners",
          "generatedAt",
        ],
        properties: {
          status: { type: "string", const: "ok" },
          service: { type: "string" },
          version: { type: "string" },
          environment: { type: "string", enum: ["development", "test", "production"] },
          mining: { $ref: "#/components/schemas/MiningStatus" },
          epoch: { type: ["integer", "null"], minimum: 0 },
          jobs: { type: "integer", minimum: 0 },
          shares: {
            type: "object",
            required: ["total", "accepted", "pending", "rejected", "blocked"],
            properties: {
              total: { type: "integer", minimum: 0 },
              accepted: { type: "integer", minimum: 0 },
              pending: { type: "integer", minimum: 0 },
              rejected: { type: "integer", minimum: 0 },
              blocked: { type: "integer", minimum: 0 },
            },
          },
          qualifiedIdentities: { type: "integer", minimum: 0 },
          revenue: {
            type: "object",
            required: ["epoch", "qualifiedSeats", "gross", "fee", "net", "formula"],
            properties: {
              epoch: { type: ["integer", "null"], minimum: 0 },
              qualifiedSeats: { type: "integer", minimum: 0 },
              gross: { type: "string", pattern: "^[0-9]+$" },
              fee: { type: "string", pattern: "^[0-9]+$" },
              net: { type: "string", pattern: "^[0-9]+$" },
              formula: { type: "string" },
            },
          },
          miners: {
            type: "object",
            required: ["profiles", "rigs"],
            properties: {
              profiles: { type: "integer", minimum: 0 },
              rigs: { type: "integer", minimum: 0 },
            },
          },
          generatedAt: { type: "string", format: "date-time" },
          network: {
            allOf: [{ $ref: "#/components/schemas/PublicNetwork" }],
            description:
              "Present only when the optional Glyph API is configured and returned data " +
              "(possibly stale). Omitted rather than estimated.",
          },
        },
      },
      PublicNetwork: {
        type: "object",
        required: ["status", "tick", "epoch", "asOf", "stale"],
        properties: {
          status: { type: ["string", "null"] },
          tick: { type: ["integer", "null"], minimum: 0 },
          epoch: { type: ["integer", "null"], minimum: 0 },
          asOf: { type: "string", format: "date-time" },
          stale: { type: "boolean" },
        },
      },
      AuthSignUp: {
        type: "object",
        required: ["username", "password"],
        properties: {
          username: { type: "string", pattern: "^[a-z0-9_]+$" },
          password: { type: "string" },
          displayUsername: { type: "string" },
          name: { type: "string" },
          email: { type: "string", description: "Ignored; the pool derives a synthetic email." },
          captchaToken: { type: "string" },
        },
      },
      AuthSignIn: {
        type: "object",
        required: ["username", "password"],
        properties: {
          username: { type: "string" },
          password: { type: "string" },
          rememberMe: { type: "boolean" },
        },
      },
      SessionUser: {
        type: "object",
        required: ["id", "username", "role", "createdAt"],
        properties: {
          id: { type: "string" },
          username: { type: "string" },
          displayUsername: { type: ["string", "null"] },
          role: { type: "string" },
          createdAt: { type: "string", format: "date-time" },
        },
        additionalProperties: true,
      },
      SessionUserEnvelope: {
        type: "object",
        required: ["user"],
        properties: { user: { $ref: "#/components/schemas/SessionUser" } },
      },
      MeOverview: {
        type: "object",
        required: ["user", "miner", "miners", "session", "pool"],
        properties: {
          user: { $ref: "#/components/schemas/SessionUser" },
          miner: {
            type: ["object", "null"],
            properties: {
              displayName: { type: "string" },
              createdAt: { type: "string", format: "date-time" },
            },
          },
          miners: { type: "integer", minimum: 0 },
          session: {
            type: "object",
            required: ["expiresAt"],
            properties: { expiresAt: { type: "string", format: "date-time" } },
          },
          pool: {
            type: "object",
            required: ["status", "version", "environment"],
            properties: {
              status: { type: "string" },
              version: { type: "string" },
              environment: { type: "string" },
            },
          },
        },
      },
      Rig: {
        type: "object",
        required: ["id", "name", "tokenPrefix", "createdAt"],
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string", maxLength: 64 },
          tokenPrefix: { type: "string" },
          createdAt: { type: "string", format: "date-time" },
          lastSeenAt: { type: ["string", "null"], format: "date-time" },
          revokedAt: { type: ["string", "null"], format: "date-time" },
          rotatedAt: { type: ["string", "null"], format: "date-time" },
          telemetry: {
            oneOf: [{ $ref: "#/components/schemas/RigTelemetry" }, { type: "null" }],
          },
        },
      },
      RigTelemetry: {
        type: "object",
        required: ["epoch", "sampledAt", "windowMs", "hashesPerSecond", "devices", "lanes"],
        properties: {
          epoch: { type: "integer" },
          sampledAt: { type: "string", format: "date-time" },
          windowMs: { type: "integer" },
          hashesPerSecond: { type: "string" },
          devices: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "hashesPerSecond"],
              properties: {
                id: { type: "string" },
                hashesPerSecond: { type: "string" },
                kind: { type: "string", enum: ["cpu", "gpu"] },
                model: { type: "string" },
                utilizationPercent: { type: "number", minimum: 0, maximum: 100 },
                temperatureC: { type: "number", minimum: 0 },
                powerW: { type: "number", minimum: 0 },
                fanPercent: { type: "number", minimum: 0, maximum: 100 },
                fanRpm: { type: "integer", minimum: 0 },
                coreClockMhz: { type: "integer", minimum: 0 },
                memoryClockMhz: { type: "integer", minimum: 0 },
                memoryUsedMb: { type: "integer", minimum: 0 },
                memoryTotalMb: { type: "integer", minimum: 0 },
                threads: { type: "integer", minimum: 0 },
              },
            },
          },
          details: {
            oneOf: [{ $ref: "#/components/schemas/MinerTelemetryDetails" }, { type: "null" }],
          },
          backend: { type: ["string", "null"], enum: ["cpu", "gpu", "auto", null] },
          threads: { type: ["integer", "null"] },
          jobId: {
            type: ["string", "null"],
            description:
              "Job id when every live lane agrees; the literal `multiple` otherwise; null with no live lane.",
          },
          shares: {
            type: ["object", "null"],
            required: ["submitted", "accepted", "rejected"],
            properties: {
              submitted: { type: "integer", minimum: 0 },
              accepted: { type: "integer", minimum: 0 },
              rejected: { type: "integer", minimum: 0 },
            },
          },
          lanes: {
            type: "array",
            description:
              "Live lanes (reported within 10 s), sorted by lane. Identity comes from the active " +
              "lease for that lane and epoch; an empty array means no live lane.",
            items: { $ref: "#/components/schemas/RigTelemetryLane" },
          },
        },
      },
      RigTelemetryLane: {
        type: "object",
        required: ["lane", "hashesPerSecond", "updatedAt"],
        properties: {
          lane: { type: "integer", minimum: 0 },
          identity: { type: ["string", "null"] },
          jobId: { type: ["string", "null"] },
          state: { type: ["string", "null"] },
          hashesPerSecond: { type: "string" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      MinerTelemetryDetails: {
        type: "object",
        description:
          "Advisory miner diagnostics. Every field is optional; the miner omits what it cannot observe.",
        properties: {
          algorithm: { type: "string" },
          endpoint: { type: "string" },
          uptimeSeconds: { type: "integer", minimum: 0 },
          attempts: { type: "integer", minimum: 0 },
          candidates: { type: "integer", minimum: 0 },
          bestScore: { type: "string" },
          shares: {
            type: "object",
            properties: {
              inflight: { type: "integer", minimum: 0 },
              queued: { type: "integer", minimum: 0 },
              stale: { type: "integer", minimum: 0 },
              duplicates: { type: "integer", minimum: 0 },
              providerPending: { type: "integer", minimum: 0 },
            },
          },
          jobDeadline: { type: "integer", minimum: 0 },
          phase: { type: "string", enum: ["open", "mining", "closing", "closed"] },
          poolThreshold: { type: "string" },
          networkThreshold: { type: "string" },
          rttMs: { type: "number", minimum: 0 },
        },
      },
      RigList: {
        type: "object",
        required: ["rigs"],
        properties: { rigs: { type: "array", items: { $ref: "#/components/schemas/Rig" } } },
      },
      RigEnvelope: {
        type: "object",
        required: ["rig"],
        properties: { rig: { $ref: "#/components/schemas/Rig" } },
      },
      RigCreated: {
        type: "object",
        required: ["rig", "token"],
        properties: {
          rig: { $ref: "#/components/schemas/Rig" },
          token: { type: "string", description: "Opaque `gpr_...` credential, returned once." },
        },
      },
      RigName: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string", minLength: 1, maxLength: 64 } },
      },
      AccountingMode: {
        type: "object",
        required: ["userId", "mode", "effectiveMode"],
        properties: {
          userId: { type: "string" },
          mode: { type: "string", enum: ["solo", "pplns"] },
          effectiveMode: { type: "string", enum: ["solo", "pplns"] },
        },
      },
      ModeSet: {
        type: "object",
        required: ["subjectType", "subjectId", "mode"],
        properties: {
          subjectType: { type: "string", enum: ["user", "rig"] },
          subjectId: { type: "string" },
          mode: { type: "string", enum: ["solo", "pplns"] },
        },
      },
      UserMode: {
        type: "object",
        required: ["mode"],
        properties: {
          mode: { type: "string", enum: ["solo", "pplns"] },
          rigId: { type: "string" },
        },
      },
      AdminMode: {
        type: "object",
        required: ["subjectType", "subjectId", "mode"],
        properties: {
          subjectType: { type: "string", enum: ["user", "rig"] },
          subjectId: { type: "string" },
          mode: { type: "string", enum: ["solo", "pplns"] },
        },
      },
      Binding: {
        type: "object",
        required: ["userId"],
        properties: { userId: { type: "string" }, rigId: { type: "string" } },
      },
      CreditBatch: {
        type: "object",
        required: ["workEpoch", "evidence", "evidenceRef"],
        properties: {
          workEpoch: { type: "integer", minimum: 0 },
          evidence: { type: "string", enum: ["onchain", "epoch_close"] },
          evidenceRef: { type: "string", maxLength: 200 },
          shares: {
            type: "array",
            items: {
              type: "object",
              required: ["shareId"],
              properties: {
                shareId: { type: "string" },
                shift: { type: "integer", minimum: 0, maximum: 168 },
                onchainTick: { type: "integer", minimum: 0 },
                onchainIndex: { type: "integer", minimum: 0 },
              },
            },
          },
        },
      },
      Settlement: {
        type: "object",
        required: ["revenueEpoch", "workEpoch", "scope", "amount", "source", "reference"],
        properties: {
          revenueEpoch: { type: "integer", minimum: 0 },
          workEpoch: { type: "integer", minimum: 0 },
          scope: { type: "string", enum: ["identity", "epoch"] },
          identity: { type: "string" },
          amount: { type: ["string", "integer"], description: "Positive integer QU amount." },
          source: { type: "string", maxLength: 200 },
          reference: { type: "string", maxLength: 200 },
          feeBps: { type: "integer", minimum: 0, maximum: 10000, default: 600 },
          windowEpochs: { type: "integer", minimum: 1, maximum: 64 },
        },
      },
      Address: {
        type: "object",
        required: ["address"],
        properties: { address: { type: "string", minLength: 1, maxLength: 80 } },
      },
      Destination: {
        type: "object",
        required: ["destination"],
        properties: {
          destination: {
            type: ["object", "null"],
            properties: {
              address: { type: "string" },
              status: { type: "string" },
            },
          },
        },
      },
      PayoutRequest: {
        type: "object",
        required: ["amount"],
        properties: {
          amount: { type: ["string", "integer"], description: "Positive integer QU amount." },
        },
      },
      PaidPayout: {
        type: "object",
        required: ["txReference"],
        properties: { txReference: { type: "string", maxLength: 128 } },
      },
      Payout: {
        type: "object",
        required: ["id", "userId", "amount", "address", "status", "requestedAt"],
        properties: {
          id: { type: "string", format: "uuid" },
          userId: { type: "string" },
          amount: { type: "string" },
          address: { type: "string" },
          status: { type: "string" },
          txReference: { type: ["string", "null"] },
          requestedAt: { type: "string", format: "date-time" },
          approvedAt: { type: ["string", "null"], format: "date-time" },
          paidAt: { type: ["string", "null"], format: "date-time" },
          cancelledAt: { type: ["string", "null"], format: "date-time" },
        },
      },
      PayoutEnvelope: {
        type: "object",
        required: ["payout"],
        properties: { payout: { $ref: "#/components/schemas/Payout" } },
      },
      Payouts: {
        type: "object",
        required: ["payouts"],
        properties: { payouts: { type: "array", items: { $ref: "#/components/schemas/Payout" } } },
      },
      RigCredits: {
        type: "object",
        required: ["summary", "credits"],
        properties: {
          summary: {
            type: ["object", "null"],
            properties: {
              workEpoch: { type: "integer" },
              mode: { type: "string", enum: ["solo", "pplns"] },
              shares: { type: "integer" },
              weight: { type: "string" },
            },
          },
          credits: {
            type: "array",
            items: {
              type: "object",
              required: ["shareId", "mode", "workEpoch", "providerScore", "weight"],
              properties: {
                shareId: { type: "string" },
                mode: { type: "string" },
                workEpoch: { type: "integer" },
                providerScore: { type: "string" },
                providerShift: { type: "integer" },
                weight: { type: "string" },
                evidence: { type: "string" },
                createdAt: { type: "string", format: "date-time" },
              },
            },
          },
        },
      },
      RigPayout: {
        type: "object",
        required: ["id", "amount", "status", "requestedAt"],
        properties: {
          id: { type: "string", format: "uuid" },
          amount: { type: "string" },
          status: { type: "string" },
          txReference: { type: ["string", "null"] },
          requestedAt: { type: "string", format: "date-time" },
          approvedAt: { type: ["string", "null"], format: "date-time" },
          paidAt: { type: ["string", "null"], format: "date-time" },
          cancelledAt: { type: ["string", "null"], format: "date-time" },
        },
      },
      RigPayouts: {
        type: "object",
        required: ["payouts"],
        properties: {
          payouts: { type: "array", items: { $ref: "#/components/schemas/RigPayout" } },
        },
      },
      Balance: {
        type: "object",
        required: ["currency", "available", "reserved", "paid"],
        properties: {
          currency: { type: "string", const: "QU" },
          available: { type: "string" },
          reserved: { type: "string" },
          paid: { type: "string" },
        },
      },
      Credits: {
        type: "object",
        required: ["summary", "credits"],
        properties: {
          summary: {
            type: ["object", "null"],
            properties: {
              workEpoch: { type: "integer" },
              shares: { type: "integer" },
              weight: { type: "string" },
            },
            additionalProperties: true,
          },
          credits: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      Allocations: {
        type: "object",
        required: ["allocations"],
        properties: {
          allocations: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      AdminOverview: {
        type: "object",
        required: ["users", "sessions", "miners", "system", "recentUsers"],
        properties: {
          users: {
            type: "object",
            required: ["total", "admins", "banned"],
            properties: {
              total: { type: "integer" },
              admins: { type: "integer" },
              banned: { type: "integer" },
            },
          },
          sessions: {
            type: "object",
            required: ["active"],
            properties: { active: { type: "integer" } },
          },
          miners: {
            type: "object",
            required: ["profiles"],
            properties: { profiles: { type: "integer" } },
          },
          system: {
            type: "object",
            properties: {
              environment: { type: "string" },
              version: { type: "string" },
              uptimeSeconds: { type: "number" },
              providerConfigured: { type: "boolean" },
              scorerConfigured: { type: "boolean" },
              turnstileConfigured: { type: "boolean" },
              mining: { type: "object", additionalProperties: true },
            },
            additionalProperties: true,
          },
          recentUsers: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      AdminMiningOverview: {
        type: "object",
        required: [
          "epoch",
          "identities",
          "candidates",
          "records",
          "recordsPerHour",
          "progress",
          "scores",
          "generatedAt",
        ],
        properties: {
          epoch: { type: "integer", minimum: 0 },
          identities: { type: "array", items: { type: "object", additionalProperties: true } },
          candidates: { type: "array", items: { type: "object", additionalProperties: true } },
          records: {
            type: "object",
            required: [
              "poolAccepted",
              "providerAccepted",
              "onchain",
              "recordCandidates",
              "records",
              "acceptedLastHour",
              "recordsLastHour",
            ],
            properties: {
              poolAccepted: {
                type: "integer",
                minimum: 0,
                description: "Shares with a pool-accepted verdict for the epoch.",
              },
              providerAccepted: {
                type: "integer",
                minimum: 0,
                description: "Provider submissions in the accepted state for the epoch.",
              },
              onchain: {
                type: "integer",
                minimum: 0,
                description: "Provider submissions with an on-chain receipt for the epoch.",
              },
              recordCandidates: {
                type: "integer",
                minimum: 0,
                description:
                  "Accepted submissions whose (shift, providerScore) strictly beats the identity record.",
              },
              records: {
                type: "integer",
                minimum: 0,
                description: "Stored identity records for the epoch.",
              },
              acceptedLastHour: {
                type: "integer",
                minimum: 0,
                description: "Provider submissions accepted in the last hour.",
              },
              recordsLastHour: {
                type: "integer",
                minimum: 0,
                description: "Identity record advancements appended in the last hour.",
              },
            },
          },
          recordsPerHour: {
            type: "integer",
            minimum: 0,
            description: "Compatibility alias for records.recordsLastHour.",
          },
          progress: {
            type: "object",
            required: [
              "jobs",
              "shares",
              "accepted",
              "pending",
              "rejected",
              "blocked",
              "qualifiedIdentities",
            ],
            properties: {
              jobs: { type: "integer" },
              shares: { type: "integer" },
              accepted: { type: "integer" },
              pending: { type: "integer" },
              rejected: { type: "integer" },
              blocked: { type: "integer" },
              qualifiedIdentities: { type: "integer" },
            },
          },
          scores: {
            type: "object",
            properties: {
              min: { type: ["string", "null"] },
              average: { type: ["string", "null"] },
              max: { type: ["string", "null"] },
            },
          },
          generatedAt: { type: "string", format: "date-time" },
        },
      },
      AdminStatus: {
        type: "object",
        required: ["generatedAt", "shareDiagnostics"],
        properties: {
          generatedAt: { type: "string", format: "date-time" },
          telemetry: {
            type: "array",
            description:
              "Per-rig telemetry aggregate; `lanes` exposes each live lane's identity and job.",
            items: {
              type: "object",
              required: ["rigId", "rigName", "lanes"],
              properties: {
                rigId: { type: "string", format: "uuid" },
                rigName: { type: "string" },
                state: { type: ["string", "null"] },
                backend: { type: ["string", "null"] },
                threads: { type: ["integer", "null"] },
                hashesPerSecond: { type: ["string", "null"] },
                epoch: { type: ["integer", "null"] },
                jobId: {
                  type: ["string", "null"],
                  description:
                    "Job id when every live lane agrees (null only when all agree on null); " +
                    "the literal `multiple` when any lane disagrees.",
                },
                accepted: { type: ["integer", "null"] },
                rejected: { type: ["integer", "null"] },
                updatedAt: { type: ["string", "null"], format: "date-time" },
                lastSeenAt: { type: ["string", "null"], format: "date-time" },
                revokedAt: { type: ["string", "null"], format: "date-time" },
                lanes: {
                  type: "array",
                  items: { $ref: "#/components/schemas/RigTelemetryLane" },
                },
              },
            },
          },
          shareDiagnostics: {
            type: "object",
            required: ["epoch", "rigs"],
            properties: {
              epoch: {
                type: ["integer", "null"],
                description:
                  "Epoch the per-rig counters describe. Defaults to the newest job epoch.",
              },
              rigs: {
                type: "array",
                description: "At most 200 rigs that have received at least one job.",
                items: { $ref: "#/components/schemas/RigShareDiagnostic" },
              },
            },
          },
        },
        additionalProperties: true,
      },
      RigShareDiagnostic: {
        type: "object",
        required: [
          "rigId",
          "rigName",
          "lastJob",
          "shares",
          "latestVerdicts",
          "verdictReasons",
          "providerSubmissions",
        ],
        properties: {
          rigId: { type: "string", format: "uuid" },
          rigName: { type: "string" },
          lastJob: {
            type: ["object", "null"],
            description: "Latest job issued to the rig, across all epochs.",
            required: ["jobId", "epoch", "issuedAt", "deadline"],
            properties: {
              jobId: { type: "string" },
              epoch: { type: "integer" },
              issuedAt: { type: "string", format: "date-time" },
              deadline: { type: "string", format: "date-time" },
              cancelledAt: { type: ["string", "null"], format: "date-time" },
              cancelReason: {
                type: ["string", "null"],
                description: "`replaced`, `expired`, `epoch_closed` or `draining`.",
              },
            },
          },
          shares: {
            type: "object",
            required: ["total", "byStatus"],
            properties: {
              total: { type: "integer" },
              byStatus: {
                type: "object",
                description: "Share count by durable status: pending, accepted, rejected, stale.",
                additionalProperties: { type: "integer" },
              },
            },
          },
          latestVerdicts: {
            type: "array",
            description: "The five newest verdicts for the diagnostic epoch, newest first.",
            items: { $ref: "#/components/schemas/RigShareVerdict" },
          },
          verdictReasons: {
            type: "array",
            description:
              "Counts of the latest revision per share/stage with a non-null reason code, largest first.",
            items: {
              type: "object",
              required: ["stage", "status", "reasonCode", "count"],
              properties: {
                stage: { type: "string", enum: ["pool", "provider"] },
                status: { type: "string" },
                reasonCode: { type: "string", example: "PROVIDER_STALE" },
                count: { type: "integer" },
              },
            },
          },
          providerSubmissions: {
            type: "object",
            required: ["total", "byState", "latest"],
            properties: {
              total: { type: "integer" },
              byState: {
                type: "object",
                description:
                  "Submission journal state counts: pending, submitting, awaiting_verdict, " +
                  "accepted_uncommitted, accepted, rejected, duplicate, stale, failed, " +
                  "blocked, final_conflict.",
                additionalProperties: { type: "integer" },
              },
              latest: {
                type: ["object", "null"],
                required: ["state", "attempts"],
                properties: {
                  state: { type: "string" },
                  attempts: { type: "integer" },
                  providerStatus: { type: ["string", "null"] },
                  providerVerdict: { type: ["string", "null"] },
                  submittedAt: { type: ["string", "null"], format: "date-time" },
                  finalizedAt: { type: ["string", "null"], format: "date-time" },
                  nextAttemptAt: { type: ["string", "null"], format: "date-time" },
                  updatedAt: { type: ["string", "null"], format: "date-time" },
                  lastError: {
                    type: ["string", "null"],
                    description:
                      "Truncated operator message; provider tokens and endpoint URLs are stripped.",
                  },
                },
                additionalProperties: true,
              },
            },
          },
        },
        additionalProperties: true,
      },
      RigShareVerdict: {
        type: "object",
        required: ["shareId", "jobId", "stage", "status", "final", "createdAt"],
        properties: {
          shareId: { type: "string", format: "uuid" },
          jobId: { type: "string" },
          stage: { type: "string", enum: ["pool", "provider"] },
          status: { type: "string", enum: ["accepted", "rejected", "stale"] },
          final: { type: "boolean" },
          reasonCode: { type: ["string", "null"] },
          providerStatus: { type: ["string", "null"] },
          score: { type: ["string", "null"] },
          shift: { type: ["integer", "null"] },
          createdAt: { type: "string", format: "date-time" },
        },
        additionalProperties: true,
      },
      Integrity: {
        type: "object",
        properties: {
          unbalanced: { type: "array", items: { type: "object", additionalProperties: true } },
          duplicateKeys: { type: "integer" },
        },
        additionalProperties: true,
      },
    },
  },
} as const;
