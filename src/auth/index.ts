import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { admin, captcha, username } from "better-auth/plugins";
import { env, isProduction } from "../config.ts";
import { db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { betterAuthRateLimitStorage } from "./rate-limit.ts";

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

function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Accounts are username-first. The address is derived exclusively on the
 * server from the normalized username, so a client cannot choose an email.
 */
function syntheticEmail(username: string): string {
  return `${username}@id.glyph-pool.invalid`;
}

/**
 * Cookie behavior differs by environment:
 *
 * - localhost: host-only cookie, `Secure` off, `SameSite=Lax`; ports do not
 *   affect cookie scope, so `localhost:3000` and `localhost:4000` share it over
 *   plain HTTP.
 * - production: `Secure` on. The canonical topology proxies `/api/*` through
 *   the web origin, so the cookie stays host-only. `COOKIE_DOMAIN` may only be
 *   the exact product subdomain when an operator deliberately shares sessions
 *   with the API host; config validation enforces that value.
 */
const cookieAttributes = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: isProduction,
  path: "/",
  ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
};

const trustedProxies = env.TRUSTED_PROXY_CIDRS;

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
    ...(isProduction
      ? {
          ipAddress: {
            // Cloudflare overwrites cf-connecting-ip at the edge. Do not trust
            // x-forwarded-for unless the operator supplies the proxy CIDRs.
            ipAddressHeaders: trustedProxies.length
              ? ["cf-connecting-ip", "x-forwarded-for"]
              : ["cf-connecting-ip"],
            ...(trustedProxies.length ? { trustedProxies } : {}),
          },
        }
      : {}),
  },
  trustedOrigins: [env.WEB_ORIGIN, env.BETTER_AUTH_URL],
  rateLimit: {
    enabled: isProduction,
    window: 60,
    max: 120,
    ...(env.REDIS_URL ? { customStorage: betterAuthRateLimitStorage } : {}),
    customRules: {
      "/sign-in/username": { window: 300, max: 10 },
      "/sign-in/email": { window: 300, max: 10 },
      "/sign-up/email": { window: 3600, max: 5 },
      "/get-session": { window: 60, max: 120 },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (newUser) => {
          if (typeof newUser.username !== "string") {
            return;
          }
          const normalized = normalizeUsername(newUser.username);
          if (!normalized) {
            return;
          }
          return {
            data: {
              ...newUser,
              username: normalized,
              email: syntheticEmail(normalized),
            },
          };
        },
      },
      update: {
        before: async (updatedUser) => {
          // The username plugin blocks the self-service route. Reject rename
          // data here as well so admin endpoints cannot move an account to a
          // different synthetic email identity.
          if (Object.hasOwn(updatedUser, "username")) {
            throw APIError.from("BAD_REQUEST", {
              code: "USERNAME_IS_IMMUTABLE",
              message: "Username cannot be changed",
            });
          }
        },
      },
    },
  },
  plugins: [
    username({
      minUsernameLength: 3,
      maxUsernameLength: 24,
      usernameNormalization: normalizeUsername,
      validationOrder: { username: "post-normalization" },
      usernameValidator: isAllowedUsername,
      immutableUsername: true,
    }),
    admin({ defaultRole: "user", adminRoles: ["admin"] }),
    ...(env.TURNSTILE_SECRET_KEY && !env.TURNSTILE_OPT_OUT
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
