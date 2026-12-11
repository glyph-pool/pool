/**
 * Explicit epoch-close credit operation.
 *
 * Creates weighted share credits for provider-final accepted shares. It does
 * NOT credit QU: balances only move after an external revenue settlement is
 * imported and distributed. Run with --dry-run first. A replay for the same
 * evidence reference is idempotent.
 */
import { and, eq } from "drizzle-orm";
import { closeDatabase, db } from "../src/db/client.ts";
import { jobs, shares, verdicts } from "../src/db/schema.ts";
import { creditConfirmedShares } from "../src/ledger/service.ts";

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) {
    if (fallback === undefined) throw new Error(`--${name} is required`);
    return fallback;
  }
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`--${name} requires a value`);
  return value;
}
const dryRun = process.argv.includes("--dry-run");
const epoch = Number(arg("epoch"));
const evidenceRef = arg("evidence-ref");
if (!Number.isSafeInteger(epoch) || epoch < 0)
  throw new Error("--epoch must be a non-negative integer");
if (evidenceRef.trim().length === 0) throw new Error("--evidence-ref must not be empty");

const rows = await db
  .select({ id: shares.id })
  .from(shares)
  .innerJoin(jobs, eq(jobs.id, shares.jobId))
  .innerJoin(
    verdicts,
    and(
      eq(verdicts.shareId, shares.id),
      eq(verdicts.stage, "provider"),
      eq(verdicts.status, "accepted"),
      eq(verdicts.final, true),
    ),
  )
  .where(and(eq(jobs.epoch, epoch), eq(shares.final, true), eq(shares.status, "accepted")));

if (dryRun) {
  console.log(
    JSON.stringify({ mode: "dry-run", workEpoch: epoch, evidenceRef, acceptedShares: rows.length }),
  );
} else {
  const result = await creditConfirmedShares(
    {
      workEpoch: epoch,
      evidence: "epoch_close",
      evidenceRef,
      shares: rows.map((row) => ({ shareId: row.id })),
    },
    { type: "admin", id: "epoch-close-cli" },
  );
  console.log(
    JSON.stringify({ mode: "committed", ...result }, (_key, value) =>
      typeof value === "bigint" ? value.toString(10) : value,
    ),
  );
}
await closeDatabase();
