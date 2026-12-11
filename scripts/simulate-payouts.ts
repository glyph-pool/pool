/**
 * Read-only weighted-payout simulation.
 *
 * Computes the published v2 weight for every provider-final accepted share in
 * one work epoch and splits a caller-supplied revenue amount with the same
 * largest-remainder rule used by `distributeEpoch`. It never writes to the
 * database and never invents revenue: pass `--revenue` explicitly.
 */
import { and, asc, eq } from "drizzle-orm";
import { closeDatabase, db } from "../src/db/client.ts";
import { jobs, providerJobIdentities, shares, verdicts } from "../src/db/schema.ts";
import {
  applyTreasuryFee,
  epochRevenue,
  seatRevenue,
  TREASURY_FEE_BPS,
} from "../src/ledger/economics.ts";
import { distributeProportional, formatUnits, parseUnits } from "../src/ledger/money.ts";
import { shareWeightV2 } from "../src/ledger/weighting.ts";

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

const epoch = Number(arg("epoch"));
const feeBps = Number(arg("fee-bps", String(TREASURY_FEE_BPS)));
const explicitRevenue = process.argv.includes("--revenue");
const overrideRevenue = explicitRevenue ? parseUnits(arg("revenue"), "revenue") : null;
const seatsArg = arg("seats", "");
if (!Number.isSafeInteger(epoch) || epoch < 0)
  throw new Error("--epoch must be a non-negative integer");
if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
  throw new Error("--fee-bps must be an integer in [0, 10000]");
}
const seatOverride = seatsArg === "" ? null : Number(seatsArg);
if (seatOverride !== null && (!Number.isSafeInteger(seatOverride) || seatOverride < 0)) {
  throw new Error("--seats must be a non-negative integer");
}

const rows = await db
  .select({
    shareId: shares.id,
    userId: providerJobIdentities.userId,
    identity: providerJobIdentities.identity,
    score: shares.score,
    shift: shares.shift,
    verdictScore: verdicts.score,
    verdictShift: verdicts.shift,
    parentScore: shares.parentScore,
    parentShift: shares.parentShift,
    poolThreshold: providerJobIdentities.poolThreshold,
    parentDepth: providerJobIdentities.parentDepth,
    verdictId: verdicts.id,
  })
  .from(shares)
  .innerJoin(jobs, eq(jobs.id, shares.jobId))
  .innerJoin(providerJobIdentities, eq(providerJobIdentities.jobId, shares.jobId))
  .innerJoin(
    verdicts,
    and(
      eq(verdicts.shareId, shares.id),
      eq(verdicts.stage, "provider"),
      eq(verdicts.status, "accepted"),
      eq(verdicts.final, true),
    ),
  )
  .where(and(eq(jobs.epoch, epoch), eq(shares.final, true), eq(shares.status, "accepted")))
  .orderBy(asc(shares.receivedAt), asc(shares.id));

const weights = new Map<string, bigint>();
const identities = new Set<string>();
const perUser = new Map<string, { shares: number; weight: bigint; best: bigint | null }>();
let totalWeight = 0n;
for (const row of rows) {
  const scoreText = row.verdictScore ?? row.score;
  if (scoreText === null) continue;
  identities.add(row.identity);
  const score = BigInt(scoreText);
  const { weight } = shareWeightV2({
    score,
    shift: row.verdictShift ?? row.shift ?? 0,
    poolThreshold: BigInt(row.poolThreshold ?? "8760"),
    parentScore: row.parentScore === null ? null : BigInt(row.parentScore),
    parentShift: row.parentShift ?? 0,
    parentDepth: row.parentDepth ?? 0,
  });
  weights.set(row.userId, (weights.get(row.userId) ?? 0n) + weight);
  const current = perUser.get(row.userId) ?? { shares: 0, weight: 0n, best: null };
  current.shares += 1;
  current.weight += weight;
  if (current.best === null || score < current.best) current.best = score;
  perUser.set(row.userId, current);
  totalWeight += weight;
}

const qualifyingSeats = seatOverride ?? identities.size;
const modeledRevenue = epochRevenue(epoch, qualifyingSeats);
const revenue = overrideRevenue ?? modeledRevenue;
const { fee, net } = applyTreasuryFee(revenue, feeBps);
const payouts = distributeProportional(net, weights);
let paid = 0n;
const result = [...perUser.entries()]
  .map(([userId, value]) => {
    const amount = payouts.get(userId) ?? 0n;
    paid += amount;
    return {
      userId,
      shares: value.shares,
      weight: value.weight.toString(10),
      bestScore: value.best === null ? null : value.best.toString(10),
      payout: formatUnits(amount),
    };
  })
  .sort((left, right) => (right.weight > left.weight ? 1 : right.weight < left.weight ? -1 : 0));

const output = {
  mode: "simulation",
  workEpoch: epoch,
  revenueEpoch: epoch + 1,
  payoutEligibleEpoch: epoch + 1,
  acceptedShares: rows.length,
  qualifyingSeats,
  seatRevenue: formatUnits(seatRevenue(epoch)),
  modeledRevenue: formatUnits(modeledRevenue),
  revenueSource: explicitRevenue ? "explicit" : "emission_model",
  totalWeight: totalWeight.toString(10),
  revenue: formatUnits(revenue),
  feeBps,
  fee: formatUnits(fee),
  net: formatUnits(net),
  distributed: formatUnits(paid),
  treasuryUnallocated: formatUnits(net - paid),
  users: result,
};
console.log(JSON.stringify(output, null, 2));
if (paid > net) throw new Error(`simulation invariant failed: distributed ${paid} > net ${net}`);
await closeDatabase();
