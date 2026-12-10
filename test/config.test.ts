import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/config.ts";

const PRODUCTION: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://glyph:strong-database-password@db:5432/glyph_pool",
  REDIS_URL: "redis://redis:6379/0",
  BETTER_AUTH_URL: "https://pool.glyphq.org",
  WEB_ORIGIN: "https://pool.glyphq.org",
  PUBLIC_API_BASE_URL: "https://api.pool.glyphq.org",
  BETTER_AUTH_SECRET: "z".repeat(48),
  TURNSTILE_SECRET_KEY: "turnstile-secret-value",
  TURNSTILE_SITE_KEY: "turnstile-site-key-value",
};

describe("production environment validation", () => {
  it("accepts the canonical same-origin topology", () => {
    const env = parseEnv(PRODUCTION);

    expect(env.BETTER_AUTH_URL).toBe("https://pool.glyphq.org");
    expect(env.WEB_ORIGIN).toBe("https://pool.glyphq.org");
    expect(env.ADMIN_USER_IDS).toEqual([]);
    expect(env.TURNSTILE_OPT_OUT).toBe(false);
  });

  it("rejects shipped placeholder secrets", () => {
    for (const secret of [
      "change-me-with-openssl-rand-base64-48",
      "replace-with-32-plus-random-bytes",
      "<required>",
      "   ",
    ]) {
      expect(() => parseEnv({ ...PRODUCTION, BETTER_AUTH_SECRET: secret })).toThrow(
        /BETTER_AUTH_SECRET/,
      );
    }
  });

  it("rejects placeholder optional secrets when they are configured", () => {
    expect(() => parseEnv({ ...PRODUCTION, PROVIDER_API_TOKEN: "change-me-provider" })).toThrow(
      /PROVIDER_API_TOKEN/,
    );
    expect(() => parseEnv({ ...PRODUCTION, METRICS_TOKEN: "<metrics-token>" })).toThrow(
      /METRICS_TOKEN/,
    );
  });

  it("requires a public HTTPS API origin for task artifacts", () => {
    expect(() => parseEnv({ ...PRODUCTION, PUBLIC_API_BASE_URL: undefined })).toThrow(
      /PUBLIC_API_BASE_URL/,
    );
    expect(() =>
      parseEnv({ ...PRODUCTION, PUBLIC_API_BASE_URL: "http://api.pool.glyphq.org" }),
    ).toThrow(/PUBLIC_API_BASE_URL must use https/);
    expect(() =>
      parseEnv({ ...PRODUCTION, PUBLIC_API_BASE_URL: "https://api.pool.glyphq.org/v1/tasks" }),
    ).toThrow(/origin without a path/);
  });

  it("rejects a public API origin that points at the provider host", () => {
    expect(() =>
      parseEnv({
        ...PRODUCTION,
        PROVIDER_BASE_URL: "https://provider.example/v1",
        PROVIDER_API_TOKEN: "provider-token-value",
        PUBLIC_API_BASE_URL: "https://provider.example",
      }),
    ).toThrow(/must not point at the provider host/);
  });

  it("rejects unsafe provider origins in production", () => {
    expect(() =>
      parseEnv({ ...PRODUCTION, PROVIDER_BASE_URL: "http://provider.glyphq.org" }),
    ).toThrow(/PROVIDER_BASE_URL must use https/);
    expect(() =>
      parseEnv({ ...PRODUCTION, PROVIDER_BASE_URL: "https://provider.example" }),
    ).toThrow(/PROVIDER_BASE_URL must not use a placeholder host/);
    expect(() =>
      parseEnv({ ...PRODUCTION, PROVIDER_BASE_URL: "https://user:pass@provider.glyphq.org" }),
    ).toThrow(/PROVIDER_BASE_URL must not contain credentials/);
  });

  it("accepts an HTTP public API origin outside production", () => {
    const env = parseEnv({
      NODE_ENV: "development",
      DATABASE_URL: "postgres://glyph:glyph@localhost:5432/glyph_pool",
      BETTER_AUTH_URL: "http://localhost:4000",
      WEB_ORIGIN: "http://localhost:3000",
      BETTER_AUTH_SECRET: "local-development-secret-0123456789",
      PUBLIC_API_BASE_URL: "http://localhost:4000/",
    });
    expect(env.PUBLIC_API_BASE_URL).toBe("http://localhost:4000");
  });

  it("validates the optional Glyph API origin", () => {
    expect(parseEnv({ ...PRODUCTION, GLYPH_API_URL: "https://api.glyphq.org" }).GLYPH_API_URL).toBe(
      "https://api.glyphq.org",
    );
    expect(parseEnv({ ...PRODUCTION, GLYPH_API_URL: undefined }).GLYPH_API_URL).toBeUndefined();
    expect(() => parseEnv({ ...PRODUCTION, GLYPH_API_URL: "https://api.glyphq.org/v1" })).toThrow(
      /GLYPH_API_URL/,
    );
    expect(() => parseEnv({ ...PRODUCTION, GLYPH_API_URL: "ftp://api.glyphq.org" })).toThrow(
      /GLYPH_API_URL/,
    );
  });

  it("requires shared Redis storage", () => {
    expect(() => parseEnv({ ...PRODUCTION, REDIS_URL: undefined })).toThrow(/REDIS_URL/);
  });

  it("requires a coherent Turnstile pair", () => {
    expect(() => parseEnv({ ...PRODUCTION, TURNSTILE_SECRET_KEY: undefined })).toThrow(
      /TURNSTILE_SECRET_KEY/,
    );
    expect(() => parseEnv({ ...PRODUCTION, TURNSTILE_SITE_KEY: undefined })).toThrow(
      /TURNSTILE_SITE_KEY/,
    );
    expect(() =>
      parseEnv({ ...PRODUCTION, TURNSTILE_SECRET_KEY: undefined, TURNSTILE_SITE_KEY: undefined }),
    ).toThrow(/TURNSTILE/);
  });

  it("rejects a placeholder Turnstile site key", () => {
    expect(() => parseEnv({ ...PRODUCTION, TURNSTILE_SITE_KEY: "<site-key>" })).toThrow(
      /TURNSTILE_SITE_KEY/,
    );
  });

  it("allows an explicit Turnstile opt-out", () => {
    const env = parseEnv({
      ...PRODUCTION,
      TURNSTILE_SECRET_KEY: undefined,
      TURNSTILE_SITE_KEY: undefined,
      TURNSTILE_OPT_OUT: "true",
    });
    expect(env.TURNSTILE_OPT_OUT).toBe(true);
  });

  it("rejects cross-origin browser auth", () => {
    expect(() =>
      parseEnv({ ...PRODUCTION, BETTER_AUTH_URL: "https://api.pool.glyphq.org" }),
    ).toThrow(/same origin as WEB_ORIGIN/);
  });

  it("only permits the product cookie domain", () => {
    expect(() => parseEnv({ ...PRODUCTION, COOKIE_DOMAIN: ".glyphq.org" })).toThrow(
      /COOKIE_DOMAIN/,
    );
    expect(parseEnv({ ...PRODUCTION, COOKIE_DOMAIN: ".pool.glyphq.org" }).COOKIE_DOMAIN).toBe(
      ".pool.glyphq.org",
    );
  });

  it("does not require Turnstile in local development", () => {
    const env = parseEnv({
      NODE_ENV: "development",
      DATABASE_URL: "postgres://glyph:glyph@localhost:5432/glyph_pool",
      BETTER_AUTH_URL: "http://localhost:3000",
      WEB_ORIGIN: "http://localhost:3000",
      BETTER_AUTH_SECRET: "local-development-secret-0123456789",
    });
    expect(env.TURNSTILE_SECRET_KEY).toBeUndefined();
    expect(env.REDIS_URL).toBeUndefined();
  });

  it("parses immutable admin user IDs without treating them as usernames", () => {
    const env = parseEnv({
      ...PRODUCTION,
      ADMIN_USER_IDS: " aBc123xyz456def ,, aBc123xyz456def , secondAdminId ",
    });
    expect(env.ADMIN_USER_IDS).toEqual(["aBc123xyz456def", "secondAdminId"]);
  });
});
