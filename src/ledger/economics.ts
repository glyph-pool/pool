/**
 * Qubic epoch revenue model.
 *
 * Gross issuance is fixed at one trillion QU per epoch across 676 computor
 * seats. GQMPROP applies its revenue-donation entries sequentially to each
 * seat's share; this module mirrors the live table for deterministic
 * simulations. It is not a source of truth for settled balances: the operator
 * still imports the realized provider statement before any payout.
 */
export const ISSUANCE_PER_EPOCH = 1_000_000_000_000n;
export const COMPUTOR_SEATS = 676;
export const TREASURY_FEE_BPS = 600;

export interface RevenueRoute {
  /** Human-readable destination, matching the GQMPROP revenue table. */
  destination: "supply_watcher" | "ccf" | "qearn";
  millionthAmount: number;
  firstEpoch: number;
}

/** Live routing entries observed on mainnet at epoch 243. */
export const REVENUE_ROUTES: readonly RevenueRoute[] = [
  { destination: "supply_watcher", millionthAmount: 775_000, firstEpoch: 227 },
  { destination: "ccf", millionthAmount: 80_000, firstEpoch: 129 },
  { destination: "qearn", millionthAmount: 122_500, firstEpoch: 137 },
];

/** Gross issuance retained by one computor seat after the routing table. */
export function seatRevenue(
  epoch: number,
  issuance: bigint = ISSUANCE_PER_EPOCH,
  seats: number = COMPUTOR_SEATS,
  routes: readonly RevenueRoute[] = REVENUE_ROUTES,
): bigint {
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("epoch must be non-negative");
  if (issuance <= 0n) throw new Error("issuance must be positive");
  if (!Number.isSafeInteger(seats) || seats <= 0) throw new Error("seats must be positive");
  let remaining = issuance / BigInt(seats);
  for (const route of routes) {
    if (epoch < route.firstEpoch) continue;
    if (
      !Number.isSafeInteger(route.millionthAmount) ||
      route.millionthAmount < 0 ||
      route.millionthAmount > 1_000_000
    ) {
      throw new Error("route millionthAmount must be in [0, 1000000]");
    }
    remaining -= (remaining * BigInt(route.millionthAmount)) / 1_000_000n;
  }
  return remaining;
}

/** Revenue for a number of qualifying computor seats in one work epoch. */
export function epochRevenue(
  epoch: number,
  qualifyingSeats: number,
  issuance: bigint = ISSUANCE_PER_EPOCH,
  routes: readonly RevenueRoute[] = REVENUE_ROUTES,
): bigint {
  if (!Number.isSafeInteger(qualifyingSeats) || qualifyingSeats < 0) {
    throw new Error("qualifyingSeats must be a non-negative integer");
  }
  return seatRevenue(epoch, issuance, COMPUTOR_SEATS, routes) * BigInt(qualifyingSeats);
}

export function applyTreasuryFee(
  gross: bigint,
  feeBps: number = TREASURY_FEE_BPS,
): { fee: bigint; net: bigint } {
  if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new Error("feeBps must be an integer in [0, 10000]");
  }
  const fee = (gross * BigInt(feeBps)) / 10_000n;
  return { fee, net: gross - fee };
}
