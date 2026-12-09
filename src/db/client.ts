import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { env } from "../config.ts";
import * as schema from "./schema.ts";

export type Db = PostgresJsDatabase<typeof schema>;

interface DatabaseConnection {
  client: Sql;
  db: Db;
}

function createDatabase(): DatabaseConnection {
  const client = postgres(env.DATABASE_URL, {
    max: env.DATABASE_POOL_MAX,
    // Hyperdrive and transaction poolers cannot use unnamed prepared statements
    // across connections, so the pool client keeps them disabled everywhere.
    prepare: false,
  });

  return {
    client,
    db: drizzle(client, { schema }),
  };
}

const globalForDb = globalThis as typeof globalThis & {
  __glyphPoolDb?: DatabaseConnection;
};

// Bun `--hot` keeps module state across reloads; reuse the client so a reload
// does not leak Postgres connections.
const database = globalForDb.__glyphPoolDb ?? createDatabase();
globalForDb.__glyphPoolDb = database;

export const db: Db = database.db;
export const sql = database.client;

/** Close the pooled connection, used by tests and graceful shutdown. */
export async function closeDatabase(): Promise<void> {
  await database.client.end({ timeout: 5 });
  if (globalForDb.__glyphPoolDb === database) {
    delete globalForDb.__glyphPoolDb;
  }
}
