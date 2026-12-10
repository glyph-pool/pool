import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { env } from "../../src/config.ts";
import * as schema from "../../src/db/schema.ts";

export interface InstrumentedDatabase {
  db: PostgresJsDatabase<typeof schema>;
  /** Raw SQL text of every statement the client sent, in order. */
  statements: string[];
  reset(): void;
  /** Statements whose normalized text starts with `prefix`. */
  count(prefix: string): number;
  close(): Promise<void>;
}

/**
 * A dedicated Postgres handle that records the statements it sends. Tests use
 * it to pin round-trip budgets (no N+1) without depending on timing, which is
 * noisy on shared CI hardware.
 */
export function instrumentDatabase(): InstrumentedDatabase {
  const statements: string[] = [];
  const client = postgres(env.DATABASE_URL, {
    max: 1,
    prepare: false,
    debug: (_connection, query) => {
      statements.push(query);
    },
  });
  return {
    db: drizzle(client, { schema }),
    statements,
    reset() {
      statements.length = 0;
    },
    count(prefix) {
      const normalized = prefix.replaceAll(/\s+/g, " ").trim().toLowerCase();
      return statements.filter((statement) =>
        statement.replaceAll(/\s+/g, " ").trim().toLowerCase().startsWith(normalized),
      ).length;
    },
    async close() {
      await client.end({ timeout: 5 });
    },
  };
}
