# Authentication and sessions

Status: implemented. `src/auth/index.ts` configures better-auth 1.7.x; browsers use cookie sessions.
Miners authenticate to GPP with opaque rig tokens issued by the rig service (`src/rigs`), not with
better-auth sessions or bearer tokens. Ledger/payout routes are implemented; payout approval is
role-checked but not step-up re-authenticated yet.

## 1. Model

| Client | Credential | Transport | Storage |
| --- | --- | --- | --- |
| Web (`pool.glyphq.org`) | HttpOnly session cookie | HTTPS through the same-origin web `/api/*` proxy | Browser cookie; server-side session row + 60 s cookie cache |
| Admin browser | Session cookie + admin role | Same as web | Same as web |
| GPP miner | Opaque `gpr_...` rig token | GPP handshake | Rig service, not better-auth |
| Service-to-service | Not in scope | — | No static shared secrets between pool components |

There is one account system for people: username + password. Browser auth is same-origin; there is
no cross-origin cookie dependency and no browser-visible bearer token.

## 2. better-auth configuration

`src/auth/index.ts` is the source of truth. The implemented contract:

```ts
betterAuth({
  appName: "Glyph Pool",
  baseURL: env.BETTER_AUTH_URL, // the web origin; same origin as WEB_ORIGIN
  basePath: "/api/auth",
  secret: env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: "pg", schema }),
  emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128, autoSignIn: true },
  session: { expiresIn: 7 days, updateAge: 1 day, cookieCache: { enabled: true, maxAge: 60 } },
  advanced: {
    useSecureCookies: isProduction,
    defaultCookieAttributes: { httpOnly: true, sameSite: "lax", secure: isProduction, path: "/" },
    // production only: cf-connecting-ip; x-forwarded-for only with TRUSTED_PROXY_CIDRS
    ipAddress: { ipAddressHeaders, trustedProxies },
  },
  trustedOrigins: [env.WEB_ORIGIN, env.BETTER_AUTH_URL],
  rateLimit: { enabled: isProduction, customStorage: redisStorage, customRules: { ... } },
  databaseHooks: {
    user: {
      create: { before: /* derive normalized username + synthetic email server-side */ },
      update: { before: /* reject any username field */ },
    },
  },
  plugins: [
    username({ immutableUsername: true, /* 3–24 chars, lower-case, reserved names */ }),
    admin({ defaultRole: "user", adminRoles: ["admin"] }),
    // only when TURNSTILE_SECRET_KEY is set and TURNSTILE_OPT_OUT is false:
    captcha({ provider: "cloudflare-turnstile", endpoints: ["/sign-up/email"] }),
  ],
});
```

There is no `bearer()` plugin. `set-auth-token` is not issued, not exposed through CORS, and the web
proxy strips it from upstream responses as defense in depth.

Model names are the better-auth defaults: `user`, `session`, `account`, `verification`. The Drizzle
schema stores snake_case SQL columns while exposing the camelCase fields better-auth expects.

## 3. Username policy

- Normalized to lower-case before uniqueness checks and storage. Display casing may be preserved in
  `displayUsername` only.
- 3–24 characters, `^[a-z0-9_]+$` after normalization. No dots, dashes, spaces, confusables or
  Unicode homoglyphs.
- Reserved names are rejected: `admin`, `administrator`, `root`, `system`, `glyph`, `support`,
  `pool`, `api`, `moderator`, plus names starting with `glyph_`.
- Usernames are immutable. Self-service and admin update paths cannot change them, so the derived
  synthetic email never drifts from the login identity.
- Uniqueness is enforced by a database unique index on the normalized username, not by a pre-check
  race.

## 4. Synthetic email policy

better-auth's credential flow expects an email, but the product is username-only.

- A user-creation hook derives `email = "<normalized-username>@id.glyph-pool.invalid"` on the
  server. A client-supplied email is ignored and overwritten.
- `.invalid` is reserved by RFC 2606 and can never resolve or receive mail.
- The email is stored on `user.email`, unique, and never verified, displayed publicly or used for
  delivery.
- No verification email, marketing mail, password-reset mail or notification is ever sent to this
  address. Mail-capable integrations must ignore `.invalid` recipients.
- Sign-in is by username only. Email sign-in is disabled on the web form; the field exists only
  because better-auth requires it at the storage layer.
- Password reset by email is disabled. Recovery is an audited admin-assisted action.
- Account enumeration: sign-up responses are identical whether or not a username exists. Username
  availability is a separate rate-limited endpoint when it exists.

## 5. Web cookie flow

1. Browser posts to same-origin `https://pool.glyphq.org/api/auth/sign-up/email` or
   `/api/auth/sign-in/username` with `credentials: "include"`.
2. The Next.js `/api/*` route proxies to server-only `API_ORIGIN`, preserving `/api/auth/*` and
   mapping `/api/v1/*` to `/v1/*`.
3. better-auth sets a host-only session cookie for the web origin. Locally `NODE_ENV` is not
   `production`, `COOKIE_DOMAIN` is empty and `Secure` is off for plain HTTP on `localhost`.
4. In production `Secure` is on and the cookie remains host-only because browsers never call the
   API hostname. `COOKIE_DOMAIN` may only be empty or exactly `.pool.glyphq.org`; config validation
   rejects anything else. The exact domain is only for deployments that deliberately share sessions
   with the API host.
5. Web SSR calls authenticated endpoints on `API_ORIGIN` with the forwarded cookie. The API resolves
   the session and returns data; the cookie is never exposed to client JavaScript.
6. Sign-out calls `/api/auth/sign-out`, deletes the session row in Postgres, clears the cookie cache
   and expires the session cookie.
7. `trustedOrigins` is `[WEB_ORIGIN, BETTER_AUTH_URL]`. Set both to the canonical HTTPS web origin,
   not a wildcard.

Cookie lifetime: 7 days, refreshed at most once per day (`updateAge`). The cookie cache is short
(60 s) and avoids a database read for that window. Revocation is authoritative once the cache
expires; a stolen cookie cache is therefore valid for at most 60 s.

## 6. Sessions, Redis and rate limits

- Postgres is the authoritative session store. Redis is required in production for shared auth rate
  limiting; it is not a second session store.
- `rateLimit` is enabled in production and uses a Redis `customStorage` adapter with an atomic Lua
  fixed-window counter. Local development and tests keep the limiter disabled.
- Better Auth enforces per-IP path rules. `src/app.ts` adds per-IP+username rules for
  `POST /api/auth/sign-in/username` and per-IP sign-up rules, returning an RFC 9457
  `rate_limited` response with `Retry-After`.
- Client IP resolution trusts `cf-connecting-ip` in production. `x-forwarded-for` is only added when
  `TRUSTED_PROXY_CIDRS` names the proxies that append it. Do not expose the origin outside the
  Cloudflare edge or trusted Tunnel.
- If Redis is unreachable while limiting is enabled, auth fails closed with
  `503 auth_unavailable`; there is no in-memory fallback. `/readyz` fails while Redis is down.
- Session rotation on privilege change (promotion, password change, ban) remains a target; the admin
  plugin's session APIs are mounted but no custom revocation UI exists.

| Surface | Limit |
| --- | --- |
| Sign-up | 5 per hour per IP; Better Auth path rule also 5/hour |
| Sign-in | 10 per 5 minutes per IP + username; 50 per hour per IP |
| Session read | 120 per minute per IP |
| Password change | Target: 5 per hour per user |
| Admin accounting/payout routes | 120 per minute per admin (Postgres fixed window) |

## 7. Roles and admin surface

- Roles: `user` (default) and `admin`. No other role grants admin API access.
- `admin()` provides role and ban fields plus `/api/auth/admin/*` endpoints. `GET /v1/admin/overview`
  is implemented with an explicit role check.
- Admin bootstrap is configuration by **immutable better-auth user ID**, never by username.
  `ADMIN_USER_IDS` is a comma-separated list; startup reconciliation promotes matching rows
  idempotently. It only promotes, so manually granted admins are not demoted. Registering or
  renaming to a configured name cannot claim the role.
- To grant an admin, read that account's `user.id` from the database, add it to `ADMIN_USER_IDS`, and
  restart the pool. Audit the change out of band.
- Payout approval is implemented for an admin session (`POST /v1/admin/payouts/{id}/approve`).
  A fresh step-up re-authentication is still a target and is not enforced; the payout policy lives
  in [PAYOUTS.md](PAYOUTS.md).
- Banned users: sessions revoked, API returns `403`; GPP connections close with `4001`.
- Impersonation stays disabled in production.

## 8. Turnstile

- Turnstile is server-verified with `TURNSTILE_SECRET_KEY`; the token is never trusted client-side.
  The `captcha()` plugin protects `/sign-up/email` only, using `x-captcha-response`.
- Production requires a coherent secret + `TURNSTILE_SITE_KEY` pair. Startup rejects a missing or
  partial pair. The documented opt-out is `TURNSTILE_OPT_OUT=true`; local development needs neither.
- The web build receives only `NEXT_PUBLIC_TURNSTILE_SITE_KEY`. A site key without its matching secret
  fails closed at the pool.
- If Turnstile is degraded, sign-up fails closed. Sign-in and existing sessions remain available.
- Expected action and allowed hostnames are not pinned yet. Pin them when production keys exist.

## 9. Password and secret handling

- Passwords are hashed by better-auth's built-in password hasher; no custom crypto and no reversible
  storage. Minimum 12 characters, maximum 128 bytes.
- `BETTER_AUTH_SECRET`, `TURNSTILE_SECRET_KEY`, provider and payout tokens come from the environment
  or a secret store and are never committed. Empty values and shipped placeholders
  (`change-me*`, `replace-with*`, `<...>`) are rejected in production.
- Rotating `BETTER_AUTH_SECRET` invalidates sessions; schedule it in a maintenance window.
- Auth and admin responses never include password hashes, session tokens, provider tokens or
  internal error details.

## 10. Failure and abuse handling

| Event | Action |
| --- | --- |
| Invalid credentials | Generic `401`, counted per IP and username |
| Repeated failures | Redis-backed limits; `429` with `Retry-After` |
| Redis down | Auth fails closed with `503 auth_unavailable`; readiness fails |
| Postgres down | Startup fails; readiness fails |
| Turnstile down | Sign-up unavailable; sign-in and existing sessions remain valid |
| Admin role removal | Sessions should be revoked; admin endpoints deny immediately |
| Suspicious origin | Reject with `403`, log origin and request ID |
