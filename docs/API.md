# HTTP and WebSocket API

Status: implemented for the current single-instance runtime. Live routes: `GET /healthz`,
`GET /readyz`, `GET /metrics` (internal, bearer-token), `GET /v1/public/status`, `GET /v1/public/stats`, `GET /openapi.json`, `POST|GET /api/auth/*`,
`GET /v1/me`, `GET /v1/me/overview`, `GET /v1/admin/overview`, `GET /v1/admin/mining/overview`, the
`/v1/rigs*` rig routes, the `/v1/rig/ledger/*` rig-token routes, the `/v1/me/ledger*`, `/v1/me/payout*`
and `/v1/me/accounting-mode` accounting routes, the `/v1/admin/accounting*`,
`/v1/admin/payout*` and `/v1/admin/payout-destinations/*` admin routes,
`GET|HEAD /v1/tasks/:sha256`, and the `/gpp/v1` (alias `/v1/ws`) WebSocket. Rows below
marked **target** are contract designs, not live routes.

## 1. Hosts and versions

| Surface | URL |
| --- | --- |
| API | `https://api.pool.glyphq.org` |
| Web | `https://pool.glyphq.org` |
| WebSocket | `wss://api.pool.glyphq.org/gpp/v1` (canonical); `/v1/ws` is an alias |
| Local API | `http://localhost:4000` |
| Local web | `http://localhost:3000` |

- All HTTP routes are under `/v1` except `/api/auth/*` (better-auth), `/gpp/v1` (WebSocket),
  `/healthz`, `/readyz`, `/metrics` (private scrape endpoint) and `/openapi.json`. The OpenAPI 3.1
  document describes the pool HTTP surface (better-auth plugin internals are summarized by the
  routes the web uses); the WebSocket contract is in [PROTOCOL.md](PROTOCOL.md).
- The canonical GPP/1 upgrade path is `/gpp/v1`, as defined by the protocol version contract. The
  pool also accepts `/v1/ws` as an alias for the same upgrade so the API surface remains stable for
  early clients; it does not select a different protocol version. New clients use `/gpp/v1`.
- Versioning is path-based. Additive fields and new endpoints are non-breaking; removing or changing
  semantics requires `/v2`. A deprecated version is supported for at least 90 days with
  `Deprecation` and `Sunset` headers.
- JSON is UTF-8 with `camelCase` keys; timestamps are ISO 8601 UTC strings. IDs are opaque strings
  even when they are UUIDs.
- Requests accept `application/json`; responses are `application/json` except errors
  (`application/problem+json`) and Prometheus metrics (`text/plain`).

## 2. Authentication

| Credential | Used by | Transport |
| --- | --- | --- |
| Session cookie | Browser | `Cookie` (HttpOnly, host-only for the web origin) |
| Opaque rig token (`gpr_...`) | GPP miners; rig ledger reads | GPP handshake and `Authorization: Bearer` on `GET /v1/rig/ledger/*` |

- Auth endpoints live under `/api/auth/*`. Session validation is `GET /api/auth/get-session`.
  Browsers call this on the same origin; the web proxy forwards to the pool.
- Sign-in is `POST /api/auth/sign-in/username`. Sign-up is `POST /api/auth/sign-up/email` with
  `username` and password; the pool derives the synthetic email server-side. No mail is sent.
- No bearer session token is issued. `set-auth-token` is not present, not exposed through CORS, and
  stripped by the web proxy.
- `/v1/me/*` requires the session cookie. `/v1/admin/*` requires an admin session; payout approval
  additionally requires a fresh step-up.
- Missing or invalid credentials return `401` with code `auth_required`; insufficient role returns
  `403` with code `forbidden`.
- See [AUTH.md](AUTH.md) for cookies, sessions, roles, Redis rate limits, Turnstile and admin IDs.

## 3. Errors (RFC 9457)

Every error response uses `application/problem+json`:

```json
{
  "type": "https://pool.glyphq.org/problems/validation-failed",
  "title": "Request validation failed",
  "status": 422,
  "detail": "One or more fields are invalid.",
  "instance": "/v1/me/miners",
  "code": "validation_failed",
  "requestId": "0199c3f2-7a1e-7c3a-9f10-2b7c1d4e8a90",
  "errors": [{ "path": "label", "code": "too_long", "message": "Must be at most 64 characters." }]
}
```

| Code | Status | Meaning |
| --- | --- | --- |
| `auth_required` | 401 | Missing/expired credential |
| `forbidden` | 403 | Authenticated but not allowed |
| `not_found` | 404 | Resource does not exist or is not visible |
| `conflict` | 409 | State conflict (duplicate, closed epoch, stale version) |
| `validation_failed` | 422 | Body/query validation |
| `idempotency_conflict` | 409 | Same idempotency key, different request |
| `rate_limited` | 429 | Limit exceeded; see `Retry-After` |
| `auth_unavailable` | 503 | Rate-limit storage unavailable; auth fails closed |
| `provider_degraded` | 503 | Provider unavailable; retry later |
| `scorer_unavailable` | 503 | Scoring unavailable; shares held |
| `epoch_closed` | 409 | Operation not valid for the epoch state |
| `internal` | 500 | Unexpected failure; use `requestId` in support |

Rules:

- Never return a 2xx envelope containing an error.
- Never expose provider URLs, provider bodies, stack traces, tokens or SQL.
- Validation errors include a stable `errors[].path` and `code`.
- `requestId` is also returned in the `X-Request-Id` header and logged.

## 4. Pagination, filtering, idempotency

- Cursor pagination, a `{data,page}` envelope and OpenAPI-described sort orders are **targets**;
  they are not implemented.
- Implemented list routes take bounded, endpoint-specific filters: `GET /v1/me/ledger/credits`
  accepts `epoch` and `limit`, `GET /v1/me/ledger/allocations` and `GET /v1/me/payouts` return the
  caller's rows, and admin audit/payout lists accept `action`/`status` and `limit`.
- `POST /v1/me/payouts` requires an `Idempotency-Key` header. A replay with the same key returns the
  stored payout; a different request under the same key returns `409 idempotency_conflict`.
- Admin accounting mutations are individually idempotent through their ledger/service keys (batch
  keys, settlement references, epoch windows, payout state transitions). They do **not** read a
  generic `Idempotency-Key` header.
- Optimistic concurrency (`If-Unmodified-Since` / `updatedAt`) is not implemented.

## 5. Public routes

No authentication and no user-specific data.

| Method | Path | Status | Description |
| --- | --- | --- | --- |
| GET | `/v1/public/status` | implemented | Service name, version, environment and the public mining component projection |
| GET | `/v1/public/stats` | implemented | Current persisted epoch, jobs/shares, qualified identities, profile/rig totals and mining status |
| GET | `/openapi.json` | implemented | OpenAPI 3.1 document for every implemented HTTP path |
| GET | `/v1/public/pool` | target | Pool name, fee, payout scheme, supported protocol versions |
| GET | `/v1/public/epochs` | target | Closed/open epoch summaries, newest first |
| GET | `/v1/public/epochs/{epochIndex}` | target | One epoch summary, aggregate shares, ledger root and receipt hash |
| GET | `/v1/public/leaderboard?epoch=&cursor=&limit=` | target | Display name, hashrate, accepted score share |

`GET /v1/public/status` returns `Cache-Control: no-store` and never includes provider URLs, reasons,
tokens or user data:

```json
{
  "status": "ok",
  "service": "glyph-pool",
  "version": "0.1.0",
  "environment": "production",
  "mining": {
    "mode": "degraded",
    "provider": "disabled",
    "scorer": "disabled",
    "gateway": "mounted"
  }
}
```

`mining.mode` is `active`, `degraded` or `stopped`. Provider/scorer values are `disabled`,
`running`/`stopped` and `disabled`/`unknown`/`ready`/`unavailable`; they describe configuration and
the last readiness observation, never fabricated work.

`GET /v1/public/stats` returns persisted aggregates only and is public-cacheable
(`Cache-Control: public, max-age=5, stale-while-revalidate=30`):

```json
{
  "status": "ok",
  "service": "glyph-pool",
  "version": "0.1.0",
  "environment": "production",
  "mining": { "mode": "active", "provider": "running", "scorer": "ready", "gateway": "mounted" },
  "epoch": 42,
  "jobs": 7,
  "shares": { "total": 120, "accepted": 100, "pending": 10, "rejected": 8, "blocked": 2 },
  "qualifiedIdentities": 5,
  "miners": { "profiles": 3, "rigs": 4 },
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "network": { "status": "ok", "tick": 123, "epoch": 42, "asOf": "2026-01-01T00:00:00.000Z", "stale": false }
}
```

- `epoch` is `null` and counts are zero before the first persisted job; the pool never invents an
  epoch.
- `jobs`/`shares`/`qualifiedIdentities` describe exactly that epoch.
- `miners.profiles` is the persisted profile count and `miners.rigs` the non-revoked rig count.
- Hashrate and live worker counts are not persisted, so they are omitted rather than estimated.
- `network` comes from the optional read-only Glyph API ([GLYPH.md](GLYPH.md)) and is omitted when
  unconfigured or unavailable; `asOf`/`stale` describe cache age.

## 6. Auth routes

Mounted at `/api/auth/*` by better-auth. Pool-specific behaviour is limited to the synthetic email
derivation and Turnstile.

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/auth/sign-up/email` | Create account with username + password (synthetic email) |
| POST | `/api/auth/sign-in/username` | Sign in with username + password |
| POST | `/api/auth/sign-out` | Revoke current session |
| GET | `/api/auth/get-session` | Validate session and return user |
| POST | `/api/auth/is-username-available` | Rate-limited availability check |
| POST | `/api/auth/change-password` | Authenticated password change |
| GET | `/api/auth/list-sessions` | List own sessions |
| POST | `/api/auth/revoke-session` | Revoke one own session |
| * | `/api/auth/admin/*` | better-auth admin plugin, admin role only |

All auth mutations are origin-checked and Turnstile-protected where configured. Responses use
better-auth's envelope; the pool does not wrap them.

## 7. Authenticated routes

Session cookie. Responses are `Cache-Control: no-store`. Implemented account routes:

| Method | Path | Description |
| --- | --- | --- |
| GET | `/v1/me` | Session user (`id`, `username`, display name, role, creation time) |
| GET | `/v1/me/overview` | Account summary, oldest miner profile, miner count and pool status |
| POST | `/v1/rigs` | Create a rig; returns the `gpr_...` credential once |
| GET | `/v1/rigs` | List the caller's rigs |
| PATCH | `/v1/rigs/{id}` | Rename a rig |
| DELETE | `/v1/rigs/{id}` | Revoke a rig |
| POST | `/v1/rigs/{id}/rotate` | Replace the credential; returns it once |
| GET | `/v1/me/accounting-mode` | Effective accounting mode (`solo` or `pplns`) |
| PUT | `/v1/me/accounting-mode` | Set the mode for the user or one owned rig |
| GET | `/v1/me/ledger/balance` | Derived available, reserved and paid balances |
| GET | `/v1/me/ledger/credits` | Confirmed credits, optional `epoch` and `limit` |
| GET | `/v1/me/ledger/allocations` | Per-epoch revenue allocations |
| GET | `/v1/me/payout-destination` | Stored payout destination |
| PUT | `/v1/me/payout-destination` | Set a 60-character Qubic payout identity |
| GET | `/v1/rig/ledger/balance` | Rig-token (`gpr_...`) read-only balance for the owning user |
| GET | `/v1/rig/ledger/credits` | Rig-token read-only credits; optional `epoch`, `limit` |
| GET | `/v1/rig/ledger/payouts` | Rig-token read-only payout history without destination or user id |
| GET | `/v1/me/payouts` | Payout requests and state |
| POST | `/v1/me/payouts` | Request a payout; `Idempotency-Key` required |
| POST | `/v1/me/payouts/{id}/cancel` | Cancel a payout that has not been paid |

Rig payloads, credential format, ownership rules and rate limits are in [RIGS.md](RIGS.md).
Accounting and payout semantics are in [PAYOUTS.md](PAYOUTS.md).

`GET /v1/me/overview` returns only persisted account state; it never fabricates hashrate, shares,
credit or payouts. `miner` is the oldest linked profile or `null`, and `miners` is the count of
profiles for the account.

Target account routes (not implemented): `PATCH /v1/me`, the `/v1/me/miners*` CRUD and workers
routes, `/v1/me/shares`, `/v1/me/credits` (superseded by `/v1/me/ledger/credits` for the
implemented slice), and session listing/revocation routes.

```json
{
  "user": {
    "id": "0199c3f2-7a1e-7c3a-9f10-2b7c1d4e8a90",
    "username": "satoshi",
    "displayUsername": "Satoshi",
    "role": "user",
    "createdAt": "2026-01-01T00:00:00.000Z"
  },
  "miner": { "displayName": "Workshop rig", "createdAt": "2026-01-01T00:05:00.000Z" },
  "miners": 1,
  "session": { "expiresAt": "2026-01-08T00:00:00.000Z" },
  "pool": { "status": "ok", "version": "0.1.0", "environment": "production" }
}
```

## 8. Admin routes

Admin role required. A non-admin session receives `403 forbidden`. Accounting mutations append a
`ledger_audit_events` row; payout state transitions are audited. Admin bootstrap is configuration,
not a hardcoded account; see [AUTH.md](AUTH.md).

| Method | Path | Description |
| --- | --- | --- |
| GET | `/v1/admin/overview` | User, session and miner counts, system flags, mining status, recent users |
| GET | `/v1/admin/status` | Operator snapshot: process, readiness, runtime, telemetry, jobs, shares, provider state and per-rig share diagnostics |
| GET | `/v1/admin/mining/overview?epoch=` | Per-identity jobs/shares, recent candidates, progress and score range |
| PUT | `/v1/admin/accounting/modes` | Set accounting mode for a user or rig |
| PUT | `/v1/admin/accounting/identities/{identity}/binding` | Bind an identity to a user (optional rig) |
| DELETE | `/v1/admin/accounting/identities/{identity}/binding` | Remove an identity binding |
| POST | `/v1/admin/accounting/credits` | Credit confirmed shares for a work epoch |
| POST | `/v1/admin/accounting/settlements` | Import an external revenue statement |
| POST | `/v1/admin/accounting/epochs/{epoch}/distribute` | Distribute a revenue epoch |
| GET | `/v1/admin/accounting/epochs/{epoch}` | Window, settlements and allocations |
| GET | `/v1/admin/accounting/integrity` | Recompute transaction totals; `409` on imbalance/duplicates |
| GET | `/v1/admin/accounting/audit?action=&limit=` | Ledger audit events |
| GET | `/v1/admin/payouts?status=&limit=` | Payout requests, optionally by state |
| GET | `/v1/admin/payouts/{id}` | One payout and its state |
| POST | `/v1/admin/payouts/{id}/approve` | Approve a requested payout |
| POST | `/v1/admin/payouts/{id}/paid` | Record an external transfer reference and mark paid |
| POST | `/v1/admin/payouts/{id}/cancel` | Cancel a payout that has not been paid |
| POST | `/v1/admin/payout-destinations/{userId}/verify` | Verify/record a user's payout destination |

Payout approval is role-checked but **not** step-up re-authenticated yet. Marking a payout `paid`
requires an operator-supplied external transfer reference; the pool cannot transfer funds.

Admin reads never include tokens or raw provider secrets. `GET /v1/admin/overview` reports SQL
counts at request time, configuration presence flags and the mining runtime status (including
machine-readable degraded reasons, never URLs or tokens). `recentUsers` is the 10 newest accounts.

`GET /v1/admin/status` returns `shareDiagnostics` for the newest job epoch (at most 200 rigs that
have received a job). Each rig entry carries:

- `lastJob`: latest `jobId`, `epoch`, `issuedAt`, `deadline`, `cancelledAt` and `cancelReason`
  (`replaced`, `expired`, `epoch_closed`, `draining`), across all epochs.
- `shares.total` and `shares.byStatus`: share counts per durable status (`pending`, `accepted`,
  `rejected`, `stale`) for the diagnostic epoch.
- `latestVerdicts`: the five newest verdicts for the epoch, newest first, with `shareId`, `jobId`,
  `stage` (`pool`/`provider`), `status`, `final`, `reasonCode`, `providerStatus`, `score`, `shift`
  and `createdAt`. No solution bytes, nonces, user IDs or credentials are returned.
- `verdictReasons`: counts of the latest revision per share/stage whose `reasonCode` is set (for
  example `PROVIDER_STALE`, `PROVIDER_UNCOMMITTED`, `SHARE_INVALID`, `SHARE_DUPLICATE`).
- `providerSubmissions.total`, `byState` and `latest`: submission journal states (`pending`,
  `submitting`, `awaiting_verdict`, `accepted_uncommitted`, `accepted`, `rejected`, `duplicate`,
  `stale`, `failed`, `blocked`, `final_conflict`), plus the newest row's attempts, provider
  status/verdict, timestamps and a truncated `lastError`. Provider tokens are already redacted at
  the client and endpoint URLs are replaced with `[url]`.

```json
{
  "users": { "total": 12, "admins": 1, "banned": 0 },
  "sessions": { "active": 4 },
  "miners": { "profiles": 3 },
  "system": {
    "environment": "production",
    "version": "0.1.0",
    "uptimeSeconds": 86400,
    "providerConfigured": true,
    "scorerConfigured": true,
    "turnstileConfigured": true,
    "mining": {
      "mode": "active",
      "reasons": [],
      "provider": { "configured": true, "running": true },
      "scorer": { "configured": true, "ready": true },
      "gateway": { "mounted": true }
    }
  },
  "recentUsers": [
    { "username": "satoshi", "role": "admin", "createdAt": "2026-01-01T00:00:00.000Z", "banned": false }
  ]
}
```

Target admin routes (not implemented): user search/edit, epoch close, draft payout creation,
payout retry/receipt, provider claims sync/status, and a separate provider health endpoint.

## 9. WebSocket

`GET /gpp/v1` (canonical) or `GET /v1/ws` (alias) with `Upgrade: websocket` and optional subprotocol
`gpp.v1`. The credential is sent inside the `hello` envelope (`auth.rigToken`), never in the URL or an
upgrade header. The wire format is one MessagePack envelope per binary frame; text frames are
rejected. See [PROTOCOL.md](PROTOCOL.md).

Handshake and session rules:

- The first frame must be `hello` with `auth.rigToken`; the pool closes `AUTH_REQUIRED` (4000) if it
  does not arrive within 10 s.
- Version and capability negotiation happens in `hello`/`welcome`; the pool sends `welcome` before
  any other message.
- Messages are capped at 256 KiB; task artifacts are fetched out of band.
- Control and application heartbeats default to 15 s; 45 s of silence closes the connection.
- Reconnect with the resume token; the pool replays unacknowledged verdicts plus the current
  `epoch`/`job`/`difficulty`. An invalid or expired token requires a fresh `hello` without `resume`.
- WS close codes: `1000` normal, `1001` going away, `1003`/`1009` protocol limits, `1013` retry
  later, `4000` auth required, `4001` auth invalid, `4002` auth expired, `4003` version
  unsupported, `4004` protocol violation, `4005` rate limited, `4006` heartbeat timeout, `4007`
  session replaced, `4008` resume unknown, `4009` server draining, `4010` provider unavailable,
  `4011` overloaded, `4012` session expired.

## 10. Health, readiness and metrics

| Method | Path | Auth | Behaviour |
| --- | --- | --- | --- |
| GET | `/healthz` | none | Process liveness only; never checks dependencies. Implemented. |
| GET | `/readyz` | none, internal network | 200 only if Postgres is reachable, the committed Drizzle journal is applied exactly, and Redis (when configured) responds. Implemented. |
| GET | `/metrics` | `Authorization: Bearer $METRICS_TOKEN` | Prometheus text (`text/plain; version=0.0.4; charset=utf-8`). 404 unless `METRICS_TOKEN` is configured and the bearer token matches. |

`/readyz` body:

```json
{
  "ready": true,
  "checks": {
    "database": "ok",
    "migrations": "ok",
    "redis": "ok"
  }
}
```

A 503 response uses the same shape with `ready: false`. Startup fails closed when Postgres is
unreachable; deployment healthchecks probe `/readyz`, not `/healthz`.

`/metrics` returns one text exposition per scrape. Live families:

- process/build: `glyph_pool_up`, `glyph_pool_build_info`, uptime, start time, RSS and heap gauges;
- HTTP: `glyph_pool_http_requests_total{method,route,status}` and
  `glyph_pool_http_request_duration_seconds{method,route}`; `route` is the matched Hono template,
  never the raw path, so `/v1/tasks/{sha256}` stays one series;
- readiness: `glyph_pool_ready`, `glyph_pool_readiness_check_ok{check}`;
- mining runtime: `glyph_pool_mining_runtime_info{mode,provider,scorer,gateway}`,
  `glyph_pool_mining_runtime_reason{reason}`, `glyph_pool_mining_runtime_degraded` and the
  provider/scorer/gateway configuration gauges;
- current mining epoch: `glyph_pool_mining_epoch`, `glyph_pool_mining_jobs{epoch}`,
  `glyph_pool_mining_shares{epoch,status}` and `glyph_pool_mining_qualified_identities{epoch}`.
  `glyph_pool_mining_metrics_available` is `0` when the database aggregate query fails.

WS, provider-client, scorer-client, ledger, payout and job-loop counters remain instrumentation
targets; see [OPERATIONS.md](OPERATIONS.md) §5. Labels never carry user, rig, identity, share,
nonce or provider reference values. The web tier never proxies `/metrics`.

## 11. Rate limits and CORS

| Group | Limit | Storage |
| --- | --- | --- |
| Auth | Per-IP and per-IP+username rules; see [AUTH.md](AUTH.md) | Redis in production |
| Rig create | 10 per hour per user | Postgres fixed window |
| Rig rotate | 20 per hour per user | Postgres fixed window |
| Payout request / destination | 10 per hour per user | Postgres fixed window |
| Ledger admin routes | 120 per minute per admin | Postgres fixed window |
| Rig ledger reads | 120 per minute per rig | Postgres fixed window |
| Public reads, `/v1/me` reads/writes | No application limit yet (target) | — |
| GPP handshakes | 10/min per IP and 30/min per authenticated user; excess gets `429` + `Retry-After` before upgrade or close `4011` after auth | 60 s windows |
| GPP session frames | 120 shares/min, 1 hashrate/s, 1 ping/s, 10 unknown types/min; third malformed frame closes `4004`; rate abuse closes `4005` | per session |

Auth 429 responses include `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining` and
`RateLimit-Reset`. Rig and payout 429 responses include `Retry-After`; rig responses also include
the three `RateLimit-*` headers. The rig ledger reads use the same fixed-window limiter. An
unavailable Redis fails auth closed; an unavailable Postgres fails the fixed-window limit closed.

CORS:

- The origin is echoed only when it exactly equals `WEB_ORIGIN`.
- `Access-Control-Allow-Credentials: true` and the configured allow-headers apply to that origin.
- Preflight is cached for 10 minutes (`maxAge: 600`).
- Other origins receive no CORS headers (the browser blocks the response); the API does not return
  a synthetic `403` for CORS.

## 12. Response headers and safety

- `X-Request-Id` on every response; trusted incoming values are validated and otherwise replaced.
- `Cache-Control: no-store` on auth-adjacent account, rig, ledger and admin responses.
- `Vary: Origin` on CORS responses.
- No explicit JSON body-size cap is implemented yet; the WebSocket frame limit is 256 KiB and
  request payload limits are enforced by field schemas.
- Unknown JSON fields are stripped by the Zod schemas rather than rejected.
- No endpoint accepts a Qubic node URL, provider URL or arbitrary callback URL from a client.
- Security headers such as `X-Content-Type-Options`, `Referrer-Policy` and HSTS are expected from
  the edge; the Hono app does not add them.
