# Authentication and sessions

Status: scaffold. This is the intended better-auth 1.7.x configuration for `src/auth`; no auth code
is checked in yet. Web uses cookie sessions, the TUI miner uses a bearer token.

## 1. Model

| Client | Credential | Transport | Storage |
| --- | --- | --- | --- |
| Web (`pool.glyphq.org`) | Session cookie | HTTPS, `credentials: include` | Browser cookie, server-side session row + Redis cache |
| TUI miner | Session token | HTTP: `Authorization: Bearer`; WS: `hello.auth.bearer` | `Bun.secrets`, service `glyph-pool` |
| Admin browser | Session cookie + admin role | HTTPS | Same as web, step-up for payout actions |
| Service-to-service | Not in scope | — | No static shared secrets between pool components |

One account system: the same username and password work in the browser and the TUI. Signing in to
either creates a normal better-auth session; the TUI simply receives the token instead of a cookie.

## 2. better-auth configuration intent

```ts
// src/auth/index.ts (shape only, not implemented)
betterAuth({
  appName: "Glyph Pool",
  baseURL: env.BETTER_AUTH_URL,
  basePath: "/api/auth",
  secret: env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: "pg" }),
  secondaryStorage: redisSecondaryStorage,
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
  },
  user: { modelName: "users" },
  session: {
    modelName: "sessions",
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    cookieCache: { enabled: true, maxAge: 60 },
  },
  advanced: {
    useSecureCookies: env.NODE_ENV === "production",
    crossSubDomainCookies: {
      enabled: Boolean(env.COOKIE_DOMAIN),
      domain: env.COOKIE_DOMAIN,
    },
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      path: "/",
    },
  },
  trustedOrigins: [env.WEB_ORIGIN],
  rateLimit: { enabled: true, storage: "secondary-storage", window: 60, max: 60 },
  plugins: [
    username({
      minUsernameLength: 3,
      maxUsernameLength: 24,
      immutableUsername: false,
      usernameNormalization: (value) => value.toLowerCase(),
    }),
    bearer(),
    admin({ defaultRole: "user", adminRoles: ["admin"] }),
    captcha({
      provider: "cloudflare-turnstile",
      secretKey: env.TURNSTILE_SECRET_KEY,
      endpoints: ["/sign-up/email", "/sign-in/username"],
    }),
  ],
});
```

Exact constructor arguments live in the implementation; the properties above are the contract:
username + password, bearer conversion, admin roles, Turnstile, Redis-backed sessions and limits.

## 3. Username policy

- Normalized to lower-case before uniqueness checks and storage. Display casing is preserved in
  `displayUsername` only.
- 3–24 characters, `^[a-z0-9_]+$` after normalization. No dots, dashes, spaces, confusables or
  Unicode homoglyphs.
- Reserved names are rejected: `admin`, `administrator`, `root`, `system`, `glyph`, `support`,
  `pool`, `api`, `moderator`, plus names starting with `glyph_` or `_`.
- Username changes are allowed at most once per 30 days and are audited. The old username is
  reserved for 90 days to prevent impersonation.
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
2. better-auth sets the session cookie. In production the cookie is `Secure`, `HttpOnly`,
   `SameSite=Lax`, `Path=/`, `Domain=.pool.glyphq.org`, so both the web host and API host receive
   it. In local development `COOKIE_DOMAIN` is empty and the cookie is host-only.
3. Web SSR calls authenticated endpoints on the API host with the forwarded cookie. The API
   resolves the session and returns data; the cookie is never exposed to client JavaScript.
4. Sign-out calls `/api/auth/sign-out`, deletes the Redis entry and expires the cookie.
5. `trustedOrigins` is exactly the web origin plus local development. Origin checks are enforced on
   state-changing requests; requests without a matching `Origin` are rejected for cookie auth.

Cookie lifetime: 7 days, refreshed at most once per day (`updateAge`). The cookie cache is short
(60 s) and only avoids a Redis round trip; revocation still wins because the session row is deleted
and the cache key is invalidated.

## 6. TUI bearer flow

1. TUI calls `POST /api/auth/sign-in/username` with username, password and Turnstile token if the
   provider requires it for non-browser clients.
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

## 7. Sessions and Redis secondary storage

- Postgres remains the source of truth for sessions; Redis is a read-through cache and the shared
  rate-limit/verification store.
- Key prefix `ba:`. Session cache TTL is at most the remaining session lifetime. Deleting a session
  deletes the cache key.
- Redis outage: authentication fails closed with `503 auth_unavailable`; the pool does not fall back
  to in-memory sessions in production. Existing WebSocket connections stay open until their next
  auth check, then close with a retryable error.
- Session rotation on privilege change: promotion to admin, password change and ban all revoke all
  sessions for the user except the current one where applicable.
- Concurrent sessions are allowed, but the account page lists them with IP, user agent, creation and
  last-use times; users can revoke any session. Admins can revoke all sessions for a user.

## 8. Roles and admin surface

- Roles: `user` (default) and `admin`. No other role grants admin API access.
- `admin()` provides role and ban fields plus `/api/auth/admin/*` endpoints. The pool additionally
  guards `/v1/admin/*` with `requireAdmin` and records an audit event for every mutation.
- Admin bootstrap is an out-of-band, audited database operation. The first registered user never
  becomes admin automatically.
- Payout approval requires an admin session and a fresh step-up check (recent authentication,
  target threshold). A session older than 15 minutes cannot approve a payout. Mainnet payouts also
  require the two distinct admin approval signatures described in [PAYOUTS.md](PAYOUTS.md); one
  admin cannot both create and approve a batch.
- Banned users: sessions revoked, WS closed with 4001 (`AUTH_INVALID`/forbidden), API returns `403`.
- Impersonation stays disabled in production; if enabled for support, it is time-boxed, audited and
  cannot approve payouts.

## 9. Turnstile and rate limits

Turnstile is server-verified with the secret key; the token is never trusted client-side. Expected
action and allowed hostnames are pinned to the web origin. Verification failure is a hard failure
except in explicit test environments with Turnstile test keys.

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
| Turnstile down | Sign-in/sign-up unavailable; existing sessions remain valid |
| Admin role removal | Sessions revoked, audit event, admin endpoints immediately deny |
| Suspicious origin | Reject with `403`, log origin and request ID |
