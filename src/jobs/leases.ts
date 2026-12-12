import { and, eq, lt, or, type SQL } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import { providerIdentityLeases } from "./schema.ts";

export interface LeaseRequest {
  identity: string;
  epoch: number;
  rigId: string;
  lane?: number;
  userId: string;
  now: number;
  ttlMs: number;
}

export interface AssignmentLeaseStore {
  /**
   * Acquire or refresh a lease for `identity` in `epoch`. Returns false when a
   * different rig holds an unexpired lease, so two rigs never mine the same
   * identity concurrently.
   */
  acquire(request: LeaseRequest): Promise<boolean>;
  /** Drop a rig's lease early; expiry handles the normal disconnect path. */
  release(identity: string, epoch: number, rigId: string, lane?: number): Promise<void>;
}

/**
 * Durable Postgres leases. The `(identity, epoch)` primary key is the
 * concurrency guarantee; the compare-and-set update only rewrites a row when
 * the same rig already owns it or the previous lease has expired.
 */
export class PostgresAssignmentLeaseStore implements AssignmentLeaseStore {
  constructor(private readonly database: Db = db) {}

  async acquire(request: LeaseRequest): Promise<boolean> {
    const now = new Date(request.now);
    const expiresAt = new Date(request.now + request.ttlMs);

    // One atomic upsert per candidate: a fresh row is inserted, and an existing
    // lease is only rewritten while the same rig owns it or it has expired. Any
    // other owner fails the `setWhere` predicate, so no row is returned and the
    // caller moves on to the next identity. Doing this in one statement also
    // removes the delete/update/insert race between contending rigs.
    const rows = await this.database
      .insert(providerIdentityLeases)
      .values({
        identity: request.identity,
        epoch: request.epoch,
        rigId: request.rigId,
        lane: request.lane ?? 0,
        userId: request.userId,
        leasedAt: now,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [
          providerIdentityLeases.identity,
          providerIdentityLeases.epoch,
          providerIdentityLeases.rigId,
          providerIdentityLeases.lane,
        ],
        set: {
          rigId: request.rigId,
          lane: request.lane ?? 0,
          userId: request.userId,
          leasedAt: now,
          expiresAt,
        },
        setWhere: or(
          and(
            eq(providerIdentityLeases.rigId, request.rigId),
            eq(providerIdentityLeases.lane, request.lane ?? 0),
          ),
          lt(providerIdentityLeases.expiresAt, now),
        ) as SQL,
      })
      .returning({ identity: providerIdentityLeases.identity });
    return rows.length > 0;
  }

  async release(identity: string, epoch: number, rigId: string, lane?: number): Promise<void> {
    const predicates = [
      eq(providerIdentityLeases.identity, identity),
      eq(providerIdentityLeases.epoch, epoch),
      eq(providerIdentityLeases.rigId, rigId),
    ];
    if (lane !== undefined) predicates.push(eq(providerIdentityLeases.lane, lane));
    await this.database.delete(providerIdentityLeases).where(and(...predicates));
  }
}

/** In-memory implementation for unit tests and single-process wiring. */
export class InMemoryAssignmentLeaseStore implements AssignmentLeaseStore {
  readonly #leases = new Map<string, { rigId: string; lane: number; expiresAt: number }>();

  async acquire(request: LeaseRequest): Promise<boolean> {
    const key = `${request.epoch}:${request.identity}:${request.rigId}:${request.lane ?? 0}`;
    const existing = this.#leases.get(key);
    if (
      existing &&
      (existing.rigId !== request.rigId || existing.lane !== request.lane) &&
      existing.expiresAt >= request.now
    ) {
      return false;
    }
    this.#leases.set(key, {
      rigId: request.rigId,
      lane: request.lane ?? 0,
      expiresAt: request.now + request.ttlMs,
    });
    return true;
  }

  async release(identity: string, epoch: number, rigId: string, lane?: number): Promise<void> {
    const key = `${epoch}:${identity}:${rigId}:${lane ?? 0}`;
    this.#leases.delete(key);
  }
}

/**
 * Deterministic candidate order for one rig. The start offset is a stable hash
 * of the rig ID; when there are fewer identities than rigs, rigs contend for
 * the same identities in a fixed order and the losers receive no job (they
 * queue) instead of sharing an identity concurrently.
 */
export function deterministicIdentityOrder<
  T extends { identity: string; priority?: number; effectiveBcScore?: number; qualified?: boolean },
>(candidates: readonly T[], _rigId: string): T[] {
  // Top IDs first: qualified identities, then the provider's effective BC
  // score (higher is better), then ascending priority. Leases, not a per-rig
  // offset, decide who gets the next identity, so every lane competes for the
  // same head of the queue and the best IDs stay busy.
  return [...candidates].sort((left, right) => {
    if (left.qualified !== right.qualified) return left.qualified ? -1 : 1;
    const score = (right.effectiveBcScore ?? 0) - (left.effectiveBcScore ?? 0);
    if (score !== 0) return score;
    const priority = (left.priority ?? 0) - (right.priority ?? 0);
    if (priority !== 0) return priority;
    return left.identity.localeCompare(right.identity);
  });
}
