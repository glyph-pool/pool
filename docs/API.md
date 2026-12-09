# HTTP and WebSocket API

Status: partially implemented. Live in the local auth slice: `GET /healthz`,
`GET /v1/public/status`, `POST|GET /api/auth/*`, `GET /v1/me`, `GET /v1/me/overview` and
`GET /v1/admin/overview`. Everything else in this document describes later slices and is not
routed yet.

## 1. Hosts and versions

| Surface | URL |
| --- | --- |
| API | `https://api.pool.glyphq.org` |
| Web | `https://pool.glyphq.org` |
| WebSocket | `wss://api.pool.glyphq.org/gpp/v1` (canonical); `/v1/ws` is an alias |
| Local API | `http://localhost:4000` |
| Local web | `http://localhost:3000` |

- All HTTP routes are under `/v1` except `/api/auth/*` (better-auth), `/gpp/v1` (WebSocket),
  `/healthz`, `/readyz`, `/metrics` and `/openapi.json`.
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
| Opaque rig token (`gpr_...`) | GPP miners | GPP handshake, issued and validated by the rig service |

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

- Cursor pagination: `?cursor=<opaque>&limit=<1..100>`; default 25.
- Response envelope:

  ```json
  { "data": [], "page": { "nextCursor": "opaque-or-null", "hasMore": false } }
  ```

- Cursors are opaque base64url values tied to a sort key and filters; invalid cursors return
  `422`. Changing filters with a cursor is rejected.
- Sort orders are fixed per endpoint and documented in OpenAPI; clients must not assume stability
  beyond the cursor.
- `Idempotency-Key` is required on admin mutations and payout actions, and accepted on `/v1/me`
  POST/PATCH. Keys are scoped per route and user, retained 24 hours. Replaying the same key with the
  same request returns the stored response; a different fingerprint returns `idempotency_conflict`.
- Optimistic concurrency: mutable resources expose `updatedAt`; `PATCH` may send
  `If-Unmodified-Since` and receives `409` on mismatch.

## 5. Public routes

No authentication. Cached at Cloudflare and with `Cache-Control`; no user-specific data.

| Method | Path | Description | Cache |
| --- | --- | --- | --- |
| GET | `/v1/public/pool` | Pool name, fee, payout scheme, supported protocol versions | 60 s |
| GET | `/v1/public/stats` | Current epoch, hashrate, active miners/workers, pool status | 5 s |
| GET | `/v1/public/epochs` | Closed/open epoch summaries, newest first | 15 s |
| GET | `/v1/public/epochs/{epochIndex}` | One epoch summary, aggregate shares, ledger root and receipt hash | 15 s |
| GET | `/v1/public/leaderboard?epoch=&cursor=&limit=` | Display name, hashrate, accepted score share | 10 s |
| GET | `/openapi.json` | OpenAPI 3.1 document for `/v1` and auth | 1 h |

Public responses never include identity, payout destination, IP, session or provider data. A miner
appears under its display name only. `stats` may be served stale during provider degradation with a
`status: "degraded"` field; it never fabricates values.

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

Session cookie. Responses are `Cache-Control: no-store`. In this slice `GET /v1/me` and
`GET /v1/me/overview` are implemented; the remaining rows describe later slices.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/v1/me` | Session user (`id`, `username`, display name, role, synthetic email) |
| GET | `/v1/me/overview` | Account summary, linked miner profile, miner count and pool status |
| PATCH | `/v1/me` | Display name |
| GET | `/v1/me/miners` | Miners with status and provider claim state |
| POST | `/v1/me/miners` | Request a miner + provider identity claim |
| GET | `/v1/me/miners/{id}` | Miner detail, workers, current job |
| PATCH | `/v1/me/miners/{id}` | Label, pause/resume |
| DELETE | `/v1/me/miners/{id}` | Revoke miner and release provider identity |
| GET | `/v1/me/miners/{id}/workers` | Workers and last-seen data |
| GET | `/v1/me/shares` | Share history, filter by epoch/status |
| GET | `/v1/me/credits` | Credits by epoch with final/pending state |
| GET | `/v1/me/payouts` | Payout history and receipt references |
| GET | `/v1/me/sessions` | Active sessions with IP/UA/timestamps |
| DELETE | `/v1/me/sessions/{id}` | Revoke a session |

Miner creation is asynchronous: the response is `202` with a claim in `pending`; the client polls
the miner or watches the WS. Deleting a miner is `202` until the provider confirms release.

`GET /v1/me/overview` returns only persisted account state; it never fabricates hashrate, shares,
credit or payouts. `miner` is the oldest linked profile or `null`, and `miners` is the count of
profiles for the account.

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
  "pool": { "status": "ok", "version": "0.0.0", "environment": "production" }
}
```

## 8. Admin routes

Admin role required; every mutation writes an audit event and accepts `Idempotency-Key`. A
non-admin session receives `403 forbidden`. Admin bootstrap is configuration, not a hardcoded
account; see [AUTH.md](AUTH.md).

| Method | Path | Description |
| --- | --- | --- |
| GET | `/v1/admin/overview` | User, session and miner counts, system configuration, recent users |
| GET | `/v1/admin/users` | Search/list users |
| PATCH | `/v1/admin/users/{id}` | Role, ban/unban, display name correction |
| GET | `/v1/admin/epochs` | All epochs with reconciliation state |
| POST | `/v1/admin/epochs/{id}/close` | Trigger guarded epoch close |
| GET | `/v1/admin/payouts` | Payout batches |
| POST | `/v1/admin/payouts` | Create draft for a closed epoch |
| POST | `/v1/admin/payouts/{id}/approve` | Step-up approval |
| POST | `/v1/admin/payouts/{id}/retry` | Retry signer/broadcast |
| GET | `/v1/admin/payouts/{id}/receipt` | Signed receipt and Merkle root |
| GET | `/v1/admin/provider/claims` | Identity claims and reconciliation state |
| POST | `/v1/admin/provider/claims/{id}/sync` | Force provider reconciliation |
| GET | `/v1/admin/audit` | Audit events, cursor-paginated |
| GET | `/v1/admin/provider/status` | Provider health, SSE cursors, assignment age |

Admin reads never include tokens or raw provider secrets. Payout receipts are downloadable as
canonical JSON and detached signature.

`GET /v1/admin/overview` reports SQL counts at request time and configuration presence flags, never
the configured values. `recentUsers` is the 10 newest accounts.

```json
{
  "users": { "total": 12, "admins": 1, "banned": 0 },
  "sessions": { "active": 4 },
  "miners": { "profiles": 3 },
  "system": {
    "environment": "production",
    "version": "0.0.0",
    "uptimeSeconds": 86400,
    "providerConfigured": true,
    "scorerConfigured": true,
    "turnstileConfigured": true
  },
  "recentUsers": [
    { "username": "satoshi", "role": "admin", "createdAt": "2026-01-01T00:00:00.000Z", "banned": false }
  ]
}
```

## 9. WebSocket

`GET /gpp/v1` (canonical) or `GET /v1/ws` (alias) with `Upgrade: websocket` and optional subprotocol
`gpp.v1`. The credential is sent inside the `hello` envelope (`auth.bearer`), never in the URL or an
upgrade header. The wire format is one MessagePack envelope per binary frame; text frames are
rejected. See [PROTOCOL.md](PROTOCOL.md).

Handshake and session rules:

- The first frame must be `hello` with `auth.bearer`; the pool closes `AUTH_REQUIRED` (4000) if it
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
| GET | `/metrics` | `Authorization: Bearer $METRICS_TOKEN` | Prometheus text format; 404 without valid token. Not implemented. |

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

The web tier uses `/healthz` for its own liveness and `/v1/public/stats` for display; it never
proxies `/metrics`.

## 11. Rate limits and CORS

| Group | Limit |
| --- | --- |
| Public reads | 300 per minute per IP (target) |
| Auth | Redis-backed per-IP and per-IP+username rules; see [AUTH.md](AUTH.md) |
| `/v1/me` reads | 120 per minute per user |
| `/v1/me` writes | 30 per minute per user |
| Admin | 120 per minute per admin |
| WS handshakes | 10 per minute per IP; 30 per minute per user |

Auth 429 responses include `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining` and
`RateLimit-Reset`. Rate limits use Redis and are enforced before the auth handler; an unavailable
Redis fails auth closed. Broader `/v1/*` per-user limits remain target work.

CORS:

- `Access-Control-Allow-Origin` is echoed only for `https://pool.glyphq.org` and local
  `http://localhost:3000`.
- `Access-Control-Allow-Credentials: true` only for those origins.
- Public GETs additionally allow `*` without credentials.
- Preflight is cached for 10 minutes. Unknown origins are rejected with `403`.

## 12. Response headers and safety

- `X-Request-Id` on every response; propagated to provider calls.
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, HSTS at the edge.
- `Cache-Control: no-store` on auth, me and admin responses.
- `Vary: Origin` on CORS responses.
- Request bodies are capped at 64 KiB for JSON; WS frames at 256 KiB.
- Unknown JSON fields are rejected on mutating endpoints unless the schema is explicitly open.
- No endpoint accepts a Qubic node URL, provider URL or arbitrary callback URL from a client.
