# Authentication and sessions

Status: implemented for the local auth slice. `src/auth/index.ts` configures better-auth 1.7.x;
web uses cookie sessions, the TUI uses a bearer token. Redis secondary storage and rate limiting
remain production work and are not wired into the local slice.

Later sections describe the target security model as well as the current slice. Where a control is
not implemented yet (Redis failover, most `/v1/admin/*` routes, payout step-up, transaction rate
limits), the text says so. Do not treat aspirational limits as live behavior.

## 1. Model

| Client | Credential | Transport | Storage |
| --- | --- | --- | --- |
| Web (`pool.glyphq.org`) | Session cookie | HTTPS, `credentials: include` | Browser cookie, server-side session row + Redis cache |
| TUI miner | Session token | HTTP: `Authorization: Bearer`; WS: `hello.auth.bearer` | `Bun.secrets`, service `glyph-pool` |
| Admin browser | Session cookie + admin role | HTTPS | Same as web, step-up for payout actions |
| Service-to-service | Not in scope | — | No static shared secrets between pool components |

One account system: the same username and password work in the browser and the TUI. Signing in to
either creates a normal better-auth session; the TUI simply receives the token instead of a cookie.

## 2. better-auth configuration

`src/auth/index.ts` is the source of truth. The implemented contract:

```ts
betterAuth({
  appName: "Glyph Pool",
  baseURL: env.BETTER_AUTH_URL,
  basePath: "/api/auth",
  secret: env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: "pg", schema }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    autoSignIn: true,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    cookieCache: { enabled: true, maxAge: 60 },
  },
  advanced: {
    useSecureCookies: isProduction,
    defaultCookieAttributes: { httpOnly: true, sameSite: "lax", secure: isProduction, path: "/" },
    // only when COOKIE_DOMAIN is set:
    crossSubDomainCookies: { enabled: true, domain: env.COOKIE_DOMAIN },
  },
  trustedOrigins: [env.WEB_ORIGIN, env.BETTER_AUTH_URL],
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          // ADMIN_USERNAMES, normalized at parse time
          if (isBootstrapAdmin(user.username)) return { data: { ...user, role: "admin" } };
        },
      },
    },
  },
  plugins: [
    username({ minUsernameLength: 3, maxUsernameLength: 24 }),
    bearer(),
    admin({ defaultRole: "user", adminRoles: ["admin"] }),
    // only when TURNSTILE_SECRET_KEY is set:
    captcha({ provider: "cloudflare-turnstile", endpoints: ["/sign-up/email"] }),
  ],
});
```

Model names are the better-auth defaults: `user`, `session`, `account`, `verification`. The
Drizzle schema stores snake_case SQL columns while exposing the camelCase field names better-auth
expects. Redis secondary storage and Redis-backed rate limits are not wired into this slice:
sessions are read from Postgres, the 60-second cookie cache is enabled, and better-auth's in-memory
rate limiter is used (disabled by default outside production).

## 3. Username policy

- Normalized to lower-case before uniqueness checks and storage. Display casing is preserved in
  `displayUsername` only.
- 3–24 characters, `^[a-z0-9_]+$` after normalization. No dots, dashes, spaces, confusables or
  Unicode homoglyphs.
- Reserved names are rejected: `admin`, `administrator`, `root`, `system`, `glyph`, `support`,
  `pool`, `api`, `moderator`, plus names starting with `glyph_`.
- Username changes are allowed by better-auth, but the once-per-30-days cooldown, audit trail and
  90-day old-name reservation are not implemented in this slice. Do not claim those guarantees
  until `username_history` and the change guard exist.
- Uniqueness is enforced by a database unique index on the normalized username, not by a pre-check
  race.

## 4. Synthetic email policy

better-auth's credential flow expects an email, but the product is username-only.

- On sign-up the API derives `email = "<normalized-username>@id.glyph-pool.invalid"`.
- `.invalid` is reserved by RFC 2606 and can never resolve or receive mail.
- The email is stored on `users.email`, unique, and never verified, displayed publicly or used for
  delivery.
- No verification email, marketing mail, password-reset mail or notification is ever sent to this
  address. Mail-capable integrations must ignore `.invalid` recipients.
- Sign-in is by username only. Email sign-in is disabled on the web form; the endpoint exists only
  because better-auth requires the field at the storage layer.
- Password reset:
  - the email reset endpoint is disabled in v1 because the synthetic address cannot receive mail;
  - authenticated change requires the current password and revokes other sessions;
  - forgotten passwords are recovered through an audited admin-assisted one-time reset, never by
    email;
  - if real email support is added later, a migration assigns a verified email and enables the
    standard reset flow. Until then, no "check your inbox" UI may exist.
- Account enumeration: sign-up responses are identical whether or not a username exists.
  Username availability is a separate rate-limited endpoint with a deliberate response.

## 5. Web cookie flow

1. Browser posts to `https://api.pool.glyphq.org/api/auth/sign-up/email` or
   `/api/auth/sign-in/username` with `credentials: "include"`.
2. better-auth sets the session cookie. Locally `NODE_ENV` is not `production`, `COOKIE_DOMAIN`
   is empty and the cookie is host-only (`localhost`) with `Secure` off. This is intentional for
   plain-HTTP local development across `localhost:3000` and `localhost:4000`; ports are not part of
   cookie scope. In production `NODE_ENV=production` sets `Secure`, and `COOKIE_DOMAIN=.pool.glyphq.org`
   shares the cookie between `pool.glyphq.org` and `api.pool.glyphq.org`. The domain is read from
   configuration and is never hardcoded.
3. Web SSR calls authenticated endpoints on the API host with the forwarded cookie. The API
   resolves the session and returns data; the cookie is never exposed to client JavaScript.
4. Sign-out calls `/api/auth/sign-out`, deletes the session row in Postgres, clears the cookie cache
   cookie and expires the session cookie.
5. `trustedOrigins` is `[WEB_ORIGIN, BETTER_AUTH_URL]`. Origin checks are enforced on state-changing
   browser requests; non-browser clients authenticate with the bearer token. Set `WEB_ORIGIN` to the
   deployed web origin, not a wildcard.

Cookie lifetime: 7 days, refreshed at most once per day (`updateAge`). The cookie cache is short
(60 s) and avoids a database read for that window. Revocation is authoritative once the cache
expires; a stolen cookie cache is therefore valid for at most 60 s. Do not claim immediate
revocation while the cache is enabled.

## 6. TUI bearer flow

1. TUI calls `POST /api/auth/sign-in/username` with username and password. Turnstile is a browser-only
   sign-up gate and is not required for TUI sign-in.
2. The bearer plugin returns the session token in the `set-auth-token` response header.
3. TUI stores it with `Bun.secrets`:

   ```ts
   await Bun.secrets.set({
     service: "glyph-pool",
     name: "session-token",
     value: token,
   });
   ```

4. HTTP API requests send `Authorization: Bearer <token>`. For GPP/1, the token is sent only in
   `hello.payload.auth.bearer`; it is never placed in the upgrade header, URL or query string.
5. `401` or `auth_invalid` clears the stored secret and prompts for a new sign-in. Network errors do
   not clear the secret.
6. Sign-out calls the revoke endpoint and deletes the secret.

The token is equivalent to a password for the session lifetime. It is never logged, never echoed in
error bodies, and never written to shell history by the TUI. `Bun.secrets` uses the OS keychain;
plain-text fallback files are not acceptable.

## 7. Sessions and storage

- In this slice Postgres is the only session store. Redis secondary storage and Redis-backed rate
  limits are not wired; the 60-second cookie cache is active and better-auth's in-memory limiter is
  used (it is disabled outside production by default).
- Production target: Redis becomes a read-through cache and the shared rate-limit/verification
  store, with key prefix `ba:` and a TTL bounded by the session lifetime. Deleting a session must
  delete the cache key.
- When Redis is added, an outage must fail authentication closed with `503 auth_unavailable`; do
  not fall back to in-memory sessions. Existing WebSocket connections stay open until their next
  auth check, then close with a retryable error.
- Session rotation on privilege change: promotion to admin, password change and ban must revoke all
  sessions for the user except the current one where applicable.
- Concurrent sessions are allowed. Better-auth's core session list/revoke endpoints are mounted by
  the auth handler; the pool does not add a session-management UI in this slice.

## 8. Roles and admin surface

- Roles: `user` (default) and `admin`. No other role grants admin API access.
- `admin()` provides role and ban fields plus `/api/auth/admin/*` endpoints, which are mounted by the
  auth handler. `GET /v1/admin/overview` is implemented with an explicit role check and returns
  `403 forbidden` to non-admins. Other pool-specific `/v1/admin/*` routes and audit events are not
  implemented in this slice.
- Admin bootstrap is configuration, never a hardcoded account. `ADMIN_USERNAMES` is a
  comma-separated list normalized to trimmed lower-case usernames. A better-auth user-creation hook
  grants `admin` to a matching account on sign-up, and server startup promotes existing matching
  accounts with an idempotent update. The first registered user never becomes admin automatically,
  and removing a username does not demote anyone.
- Payout approval requires an admin session and a fresh step-up check (recent authentication,
  target threshold). A session older than 15 minutes cannot approve a payout. Mainnet payouts also
  require the two distinct admin approval signatures described in [PAYOUTS.md](PAYOUTS.md); one
  admin cannot both create and approve a batch.
- Banned users: sessions revoked, WS closed with 4001 (`AUTH_INVALID`/forbidden), API returns `403`.
- Impersonation stays disabled in production; if enabled for support, it is time-boxed, audited and
  cannot approve payouts.

## 9. Turnstile and rate limits

Turnstile is server-verified with the secret key; the token is never trusted client-side. The
`captcha()` plugin is installed only when `TURNSTILE_SECRET_KEY` is non-empty, and it protects
`/sign-up/email` only, using the `x-captcha-response` header. Sign-in stays username/password so the
terminal client can authenticate; it is protected by edge WAF rate limits and better-auth's limiter.
Expected action and allowed hostnames are not pinned yet; do that when production Turnstile keys
exist. Verification failure is a hard failure. Local development without the secret has no captcha.

The limits above are target values. This slice does not emit `RateLimit-*` headers and does not
configure the Redis-backed per-IP/user limits. Better-auth's built-in in-memory limiter applies in
production unless `secondaryStorage` is added; local development is unlimited.

| Surface | Limit |
| --- | --- |
| Sign-up | 5 per hour per IP, 20 per day per /24 |
| Sign-in | 10 per 5 minutes per IP + username; 50 per hour per IP |
| Username availability | 30 per minute per IP |
| Session read | 120 per minute per IP |
| Bearer verification | 240 per minute per token |
| Password change | 5 per hour per user |
| Admin mutations | 120 per minute per user |

Limits are enforced in Redis with atomic counters and a fixed window; responses include
`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` and, on 429, `Retry-After`. If Redis is
unavailable, auth and login limits fail closed; public read endpoints may continue.

## 10. Password and secret handling

- Passwords are hashed by better-auth's built-in password hasher; no custom crypto and no reversible
  storage. The hash never leaves the auth module.
- Minimum 12 characters, maximum 128 bytes. Strength feedback is advisory; breached-password
  screening can be added without changing the storage format.
- Secrets (`BETTER_AUTH_SECRET`, `TURNSTILE_SECRET_KEY`) come from the environment/secret store and
  are never committed. `BETTER_AUTH_SECRET` is at least 32 random bytes.
- Rotating `BETTER_AUTH_SECRET` invalidates sessions unless a key ring with overlap is supported by
  the deployment; schedule rotation during a maintenance window otherwise.
- Auth and admin responses never include password hashes, session tokens, provider tokens or
  internal error details.

## 11. API key policy

The scaffold deliberately has **no** general-purpose API keys. The TUI uses a session token, which
is revocable and expires. If machine credentials are added later:

- they are separate from sessions, random 256-bit values shown once;
- only a SHA-256 hash is stored, with prefix for lookup;
- they carry explicit scopes, an expiry, a last-used timestamp and immediate revocation;
- they are rate-limited per key and cannot approve payouts;
- they are never accepted on browser-origin endpoints.

## 12. Failure and abuse handling

| Event | Action |
| --- | --- |
| Invalid credentials | Generic `401`, constant-time comparison, counted per IP and username |
| Repeated failures | Exponential delay after 5 failures, 15-minute lockout after 20 |
| Stolen bearer token | Revoke session, rotate, audit last-used IP/UA |
| Redis down | Auth fails closed; no in-memory fallback |
| Turnstile down | Browser sign-up unavailable; sign-in and existing sessions remain valid |
| Admin role removal | Sessions revoked, audit event, admin endpoints immediately deny |
| Suspicious origin | Reject with `403`, log origin and request ID |
