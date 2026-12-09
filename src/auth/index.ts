import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, bearer, captcha, username } from "better-auth/plugins";
import { env, isProduction } from "../config.ts";
import { db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { isBootstrapAdmin } from "./admin.ts";

/**
 * Names that must never become a miner account. They are reserved before the
 * uniqueness check so an operator cannot be impersonated by a new signup.
 */
const RESERVED_USERNAMES: Record<string, true> = {
  admin: true,
  administrator: true,
  api: true,
  glyph: true,
  moderator: true,
  pool: true,
  root: true,
  support: true,
  system: true,
};

const USERNAME_PATTERN = /^[a-z0-9_]+$/;

function isAllowedUsername(value: string): boolean {
  return (
    USERNAME_PATTERN.test(value) &&
    !Object.hasOwn(RESERVED_USERNAMES, value) &&
    !value.startsWith("glyph_")
  );
}

/**
 * Cookie behavior differs by environment:
 *
 * - localhost: host-only cookie, `Secure` off, `SameSite=Lax`; ports do not
 *   affect cookie scope, so `localhost:3000` and `localhost:4000` share it over
 *   plain HTTP.
 * - production: `Secure` on and, when `COOKIE_DOMAIN` is set to
 *   `.pool.glyphq.org`, the cookie is shared by `pool.glyphq.org` and
 *   `api.pool.glyphq.org`. The domain is configuration, never hardcoded.
 */
const cookieAttributes = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: isProduction,
  path: "/",
  ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
};

export const auth = betterAuth({
  appName: "Glyph Pool",
  baseURL: env.BETTER_AUTH_URL,
  basePath: "/api/auth",
  secret: env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: "pg", schema }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    requireEmailVerification: false,
    autoSignIn: true,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    cookieCache: { enabled: true, maxAge: 60 },
  },
  advanced: {
    useSecureCookies: isProduction,
    defaultCookieAttributes: cookieAttributes,
    ...(env.COOKIE_DOMAIN
      ? { crossSubDomainCookies: { enabled: true, domain: env.COOKIE_DOMAIN } }
      : {}),
  },
  trustedOrigins: [env.WEB_ORIGIN, env.BETTER_AUTH_URL],
  databaseHooks: {
    user: {
      create: {
        before: async (newUser) => {
          if (isBootstrapAdmin(newUser.username)) {
            return { data: { ...newUser, role: "admin" } };
          }
        },
      },
    },
  },
  plugins: [
    username({
      minUsernameLength: 3,
      maxUsernameLength: 24,
      usernameNormalization: (value) => value.toLowerCase(),
      validationOrder: { username: "post-normalization" },
      usernameValidator: isAllowedUsername,
      immutableUsername: false,
    }),
    bearer(),
    admin({ defaultRole: "user", adminRoles: ["admin"] }),
    ...(env.TURNSTILE_SECRET_KEY
      ? [
          captcha({
            provider: "cloudflare-turnstile",
            secretKey: env.TURNSTILE_SECRET_KEY,
            endpoints: ["/sign-up/email"],
          }),
        ]
      : []),
  ],
});
