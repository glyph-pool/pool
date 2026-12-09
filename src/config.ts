import { z } from "zod";

const environmentSchema = z.enum(["development", "test", "production"]);

const optionalValue = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const optionalUrl = optionalValue.pipe(z.url().optional());

const adminUsernames = z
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
          .map((username) => username.trim().toLowerCase())
          .filter((username) => username.length > 0),
      ),
    ];
  });

const envSchema = z.object({
  NODE_ENV: environmentSchema.default("development"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  DATABASE_URL: z.url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  BETTER_AUTH_URL: z.url(),
  BETTER_AUTH_SECRET: z.string().min(32, "Must be at least 32 characters"),
  WEB_ORIGIN: z.url().default("http://localhost:3000"),
  COOKIE_DOMAIN: optionalValue,
  TURNSTILE_SECRET_KEY: optionalValue,
  PROVIDER_BASE_URL: optionalUrl,
  PROVIDER_API_TOKEN: optionalValue,
  SCORER_URL: optionalUrl,
  ADMIN_USERNAMES: adminUsernames,
});

export type Environment = z.infer<typeof environmentSchema>;

export type Env = z.infer<typeof envSchema>;

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `  - ${path}: ${issue.message}`;
    })
    .join("\n");
}

function parseEnv(source: NodeJS.ProcessEnv): Env {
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
    if (env.BETTER_AUTH_SECRET.startsWith("replace-with")) {
      problems.push("BETTER_AUTH_SECRET is still a placeholder");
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
  turnstileConfigured: Boolean(env.TURNSTILE_SECRET_KEY),
} as const;
