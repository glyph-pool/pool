import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const drizzleDir = join(root, "drizzle");
const metaDir = join(drizzleDir, "meta");
const drizzleKitBin = join(root, "node_modules/drizzle-kit/bin.cjs");
const placeholderDatabaseUrl = "postgres://migration-check.invalid/glyph_pool";

interface JournalEntry {
  idx: number;
  tag: string;
}

interface Journal {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

interface Snapshot {
  id: string;
  prevId: string;
  version: string;
  dialect: string;
}

interface DrizzleConfig {
  schema: string | string[] | Record<string, unknown>;
  out: string;
  dialect: string;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function sqlFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
}

function snapshotFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((file) => /^\d{4,}_snapshot\.json$/.test(file))
    .sort();
}

function assertSameSet(label: string, actual: string[], expected: string[]): void {
  const missing = expected.filter((file) => !actual.includes(file));
  const orphaned = actual.filter((file) => !expected.includes(file));
  if (missing.length === 0 && orphaned.length === 0) return;
  const details = [
    missing.length > 0 ? `missing: ${missing.join(", ")}` : "",
    orphaned.length > 0 ? `orphaned: ${orphaned.join(", ")}` : "",
  ].filter((line) => line.length > 0);
  throw new Error(`${label} does not match the migration journal (${details.join("; ")})`);
}

async function loadConfig(): Promise<DrizzleConfig> {
  // Dynamic import is required here: drizzle.config.ts throws when
  // DATABASE_URL is absent, and a static import is evaluated before this
  // module's body can provide the placeholder value for generation.
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = previous || placeholderDatabaseUrl;
  try {
    const module = await import(new URL("../drizzle.config.ts", import.meta.url).href);
    return module.default as DrizzleConfig;
  } finally {
    if (previous === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previous;
    }
  }
}

function checkJournal(): Journal {
  const journalPath = join(metaDir, "_journal.json");
  if (!existsSync(journalPath)) {
    throw new Error(`missing migration journal: ${journalPath}`);
  }
  const journal = readJson<Journal>(journalPath);
  if (!Array.isArray(journal.entries) || journal.entries.length === 0) {
    throw new Error("migration journal has no entries");
  }

  const tags = new Set<string>();
  for (const [position, entry] of journal.entries.entries()) {
    if (entry.idx !== position) {
      throw new Error(`journal entry ${position} has idx ${entry.idx}; entries must be contiguous`);
    }
    if (tags.has(entry.tag)) {
      throw new Error(`duplicate migration tag: ${entry.tag}`);
    }
    tags.add(entry.tag);
  }

  assertSameSet(
    "drizzle/*.sql",
    sqlFiles(drizzleDir),
    journal.entries.map((entry) => `${entry.tag}.sql`),
  );
  assertSameSet(
    "drizzle/meta/*_snapshot.json",
    snapshotFiles(metaDir),
    journal.entries.map((entry) => `${String(entry.idx).padStart(4, "0")}_snapshot.json`),
  );

  let previousId = "00000000-0000-0000-0000-000000000000";
  for (const entry of journal.entries) {
    const snapshot = readJson<Snapshot>(
      join(metaDir, `${String(entry.idx).padStart(4, "0")}_snapshot.json`),
    );
    if (snapshot.prevId !== previousId) {
      throw new Error(
        `snapshot for ${entry.tag} does not chain from the previous migration ` +
          `(expected prevId ${previousId}, found ${snapshot.prevId})`,
      );
    }
    if (snapshot.dialect !== "postgresql") {
      throw new Error(`snapshot for ${entry.tag} has dialect ${snapshot.dialect}`);
    }
    previousId = snapshot.id;
  }

  return journal;
}

function runDrizzleKit(args: string[]): string {
  if (!existsSync(drizzleKitBin)) {
    throw new Error(`drizzle-kit binary not found at ${drizzleKitBin}; run bun install`);
  }
  const result = spawnSync(process.execPath, [drizzleKitBin, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL || placeholderDatabaseUrl },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `drizzle-kit ${args.join(" ")} failed (exit ${result.status}):\n${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

function checkGeneratedSchema(config: DrizzleConfig, schemaPath: string): void {
  const tempRoot = mkdtempSync(join(root, ".drizzle-check-"));
  try {
    const tempDrizzle = join(tempRoot, "drizzle");
    cpSync(drizzleDir, tempDrizzle, { recursive: true });
    const out = relative(root, tempDrizzle);
    if (out.startsWith("..")) {
      throw new Error(`temporary migration directory escaped the repository: ${out}`);
    }

    runDrizzleKit(["generate", "--dialect", config.dialect, "--schema", schemaPath, "--out", out]);

    const expected = sqlFiles(drizzleDir);
    const generated = sqlFiles(tempDrizzle);
    const drift = generated.filter((file) => !expected.includes(file));
    if (drift.length === 0) return;

    const detail = drift
      .map((file) => `--- ${file}\n${readFileSync(join(tempDrizzle, file), "utf8")}`)
      .join("\n");
    throw new Error(
      `schema drift: src/db/schema.ts no longer matches drizzle/meta. ` +
        `Run bun run db:generate and commit the result.\n${detail}`,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/**
 * Verifies the committed migrations are a complete, ordered history and that
 * the current Drizzle schema generates no additional migration.
 */
export async function checkMigrations(): Promise<void> {
  const journal = checkJournal();
  const config = await loadConfig();
  const { schema } = config;
  if (typeof schema !== "string") {
    throw new Error("drizzle.config.ts must declare a single schema path for the migration check");
  }
  const configuredOut = resolve(root, config.out);
  if (configuredOut !== drizzleDir) {
    throw new Error(
      `drizzle.config.ts out is ${configuredOut}; the migration check only supports ${drizzleDir}`,
    );
  }
  if (journal.dialect !== config.dialect) {
    throw new Error(
      `journal dialect ${journal.dialect} does not match drizzle.config.ts dialect ${config.dialect}`,
    );
  }

  runDrizzleKit(["check"]);
  checkGeneratedSchema(config, schema);
}

if (import.meta.main) {
  await checkMigrations();
  console.log("migrations are consistent with src/db/schema.ts");
}
