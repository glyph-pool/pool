import { z } from "zod";

const environmentSchema = z.enum(["development", "test", "production"]);

const optionalValue = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const optionalUrl = optionalValue.pipe(z.url().optional());

/**
 * Public API origin used in immutable task artifact URLs. It must be a bare
 * origin: a path, query, fragment or embedded credentials would produce an
 * artifact URL that does not resolve to `GET /v1/tasks/:sha256`.
 */
const publicApiOrigin = optionalValue.pipe(z.url().optional()).transform((value, ctx) => {
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    ctx.addIssue({ code: "custom", message: "must use http or https" });
    return z.NEVER;
  }
  if (
    url.pathname !== "/" ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    ctx.addIssue({
      code: "custom",
      message: "must be an origin without a path, query, fragment, or credentials",
    });
    return z.NEVER;
  }
  return url.origin;
});

const positiveInteger = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const nonNegativeInteger = (fallback: number) => z.coerce.number().int().min(0).default(fallback);

const commaSeparated = z
  .string()
  .optional()
  .transform((value) => {
    if (!value) {
      return [] as string[];
    }
    return [
      ...new Set(
        value
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      ),
    ];
  });

const booleanFlag = z
  .string()
  .optional()
  .transform((value) => {
    const normalized = value?.trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes";
  });

const adminUserIds = commaSeparated;

const envSchema = z.object({
  NODE_ENV: environmentSchema.default("development"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  DATABASE_URL: z.url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  REDIS_URL: optionalUrl,
  BETTER_AUTH_URL: z.url(),
  BETTER_AUTH_SECRET: z.string().min(32, "Must be at least 32 characters"),
  WEB_ORIGIN: z.url().default("http://localhost:3000"),
  COOKIE_DOMAIN: optionalValue,
  TURNSTILE_SECRET_KEY: optionalValue,
  TURNSTILE_SITE_KEY: optionalValue,
  TURNSTILE_OPT_OUT: booleanFlag,
  /** Bearer token for the internal `/metrics` scrape endpoint; empty disables it. */
  METRICS_TOKEN: optionalValue,
  TRUSTED_PROXY_CIDRS: commaSeparated,
  PROVIDER_BASE_URL: optionalUrl,
  PROVIDER_API_TOKEN: optionalValue,
  /** Public origin miners use to fetch `/v1/tasks/:sha256`; never the provider. */
  PUBLIC_API_BASE_URL: publicApiOrigin,
  SCORER_URL: optionalUrl,
  SCORER_TIMEOUT_MS: positiveInteger(20_000),
  SCORER_READY_TIMEOUT_MS: positiveInteger(2_000),
  SCORER_READY_CACHE_MS: nonNegativeInteger(5_000),
  /** Optional read-only Glyph API origin; empty disables network data. */
  GLYPH_API_URL: publicApiOrigin,
  /** Parallel share-verification workers polling the Postgres share queue. */
  SHARE_QUEUE_CONCURRENCY: positiveInteger(2),
  /** One lane keeps a job for this long; a successor is issued near the end. */
  JOB_TTL_MS: positiveInteger(600_000),
  /** Accepted-without-onchain reconciliation window; 0 sweeps forever. */
  MINING_UNCOMMITTED_TIMEOUT_MS: nonNegativeInteger(3_600_000),
  /** Opt-in pool-side descent worker; off unless explicitly enabled. */
  GLYPH_DESCENT_ENABLED: booleanFlag,
  /** Optional scorer origin reserved for descent; defaults to SCORER_URL. */
  DESCENT_SCORER_URL: optionalUrl,
  GLYPH_DESCENT_INTERVAL_MS: positiveInteger(10_000),
  /** Optional comma-separated provider identities for the worker to rotate. */
  GLYPH_DESCENT_IDENTITIES: commaSeparated,
  GLYPH_DESCENT_MAX_DESIGNS: positiveInteger(3),
  ADMIN_USER_IDS: adminUserIds,
});

export type Environment = z.infer<typeof environmentSchema>;

export type Env = z.infer<typeof envSchema>;

/**
 * Secret-bearing variables validated for shipped placeholder values. Anything
 * left empty is treated as "feature not configured" and is only rejected when
 * the feature is required.
 */
const SECRET_ENV_KEYS = [
  "BETTER_AUTH_SECRET",
  "PROVIDER_API_TOKEN",
  "TURNSTILE_SECRET_KEY",
  "METRICS_TOKEN",
  "PAYOUT_SIGNER_TOKEN",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
] as const;

const PLACEHOLDER_PATTERNS = [/^change-me/i, /^replace-with/i, /^<[^>]*>$/, /^changeme$/i];

const PRODUCTION_COOKIE_DOMAIN = ".pool.glyphq.org";

function isPlaceholder(value: string): boolean {
  const normalized = value.trim();
  return (
    normalized.length === 0 || PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `  - ${path}: ${issue.message}`;
    })
    .join("\n");
}

/**
 * Parse and validate an environment source. Exported so production policy can
 * be exercised without mutating the process environment.
 */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration:\n${formatIssues(parsed.error)}`);
  }

  const env = parsed.data;
  if (env.NODE_ENV === "production") {
    const problems: string[] = [];

    if (!env.BETTER_AUTH_URL.startsWith("https://")) {
      problems.push("BETTER_AUTH_URL must use https in production");
    }
    if (!env.WEB_ORIGIN.startsWith("https://")) {
      problems.push("WEB_ORIGIN must use https in production");
    }
    if (new URL(env.BETTER_AUTH_URL).origin !== new URL(env.WEB_ORIGIN).origin) {
      problems.push(
        "BETTER_AUTH_URL must be the same origin as WEB_ORIGIN; browser auth goes through the web /api proxy",
      );
    }

    if (!env.PUBLIC_API_BASE_URL) {
      problems.push(
        "PUBLIC_API_BASE_URL is required in production for immutable task artifact URLs",
      );
    } else if (!env.PUBLIC_API_BASE_URL.startsWith("https://")) {
      problems.push("PUBLIC_API_BASE_URL must use https in production");
    }

    if (
      env.PUBLIC_API_BASE_URL &&
      env.PROVIDER_BASE_URL &&
      new URL(env.PUBLIC_API_BASE_URL).host === new URL(env.PROVIDER_BASE_URL).host
    ) {
      problems.push("PUBLIC_API_BASE_URL must not point at the provider host");
    }

    if (env.PROVIDER_BASE_URL) {
      let providerUrl: URL | null = null;
      try {
        providerUrl = new URL(env.PROVIDER_BASE_URL);
      } catch {
        problems.push("PROVIDER_BASE_URL must be a valid URL");
      }
      if (providerUrl) {
        if (providerUrl.protocol !== "https:") {
          problems.push("PROVIDER_BASE_URL must use https in production");
        }
        if (providerUrl.username || providerUrl.password) {
          problems.push("PROVIDER_BASE_URL must not contain credentials");
        }
        const host = providerUrl.hostname.toLowerCase();
        if (
          host === "provider.example" ||
          host.endsWith(".example") ||
          host.endsWith(".invalid") ||
          host.endsWith(".test")
        ) {
          problems.push("PROVIDER_BASE_URL must not use a placeholder host");
        }
      }
    }

    if (!env.REDIS_URL) {
      problems.push("REDIS_URL is required in production for shared auth rate limiting");
    }

    if (env.COOKIE_DOMAIN && env.COOKIE_DOMAIN !== PRODUCTION_COOKIE_DOMAIN) {
      problems.push(`COOKIE_DOMAIN must be empty or exactly ${PRODUCTION_COOKIE_DOMAIN}`);
    }

    for (const key of SECRET_ENV_KEYS) {
      const raw = source[key];
      if (raw === undefined) {
        continue;
      }
      const value = raw.trim();
      if (key === "BETTER_AUTH_SECRET") {
        if (isPlaceholder(value)) {
          problems.push("BETTER_AUTH_SECRET must not be empty or a placeholder");
        }
        continue;
      }
      if (value.length > 0 && isPlaceholder(value)) {
        problems.push(`${key} is still a placeholder`);
      }
    }

    if (!env.TURNSTILE_OPT_OUT) {
      if (!env.TURNSTILE_SECRET_KEY) {
        problems.push(
          "TURNSTILE_SECRET_KEY is required in production unless TURNSTILE_OPT_OUT=true",
        );
      }
      if (!env.TURNSTILE_SITE_KEY) {
        problems.push("TURNSTILE_SITE_KEY is required in production unless TURNSTILE_OPT_OUT=true");
      } else if (isPlaceholder(env.TURNSTILE_SITE_KEY)) {
        problems.push("TURNSTILE_SITE_KEY is still a placeholder");
      }
    }

    if (problems.length > 0) {
      throw new Error(
        `Invalid environment configuration:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
      );
    }
  }

  return env;
}

export const env = parseEnv(process.env);

export const isProduction = env.NODE_ENV === "production";

/** Presence flags exposed by admin status; never the configured values. */
export const configurationStatus = {
  providerConfigured: Boolean(env.PROVIDER_BASE_URL && env.PROVIDER_API_TOKEN),
  scorerConfigured: Boolean(env.SCORER_URL),
  turnstileConfigured: Boolean(env.TURNSTILE_SECRET_KEY) && !env.TURNSTILE_OPT_OUT,
} as const;
