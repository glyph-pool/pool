import { and, eq, lt } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import { providerIdentityLeases } from "./schema.ts";

export interface LeaseRequest {
  identity: string;
  epoch: number;
  rigId: string;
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
  release(identity: string, epoch: number, rigId: string): Promise<void>;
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

    // Remove an expired row first: relying on an UPDATE ... WHERE expiry race
    // with another rig's INSERT is avoidable, and DELETE is idempotent.
    await this.database
      .delete(providerIdentityLeases)
      .where(
        and(
          eq(providerIdentityLeases.identity, request.identity),
          eq(providerIdentityLeases.epoch, request.epoch),
          lt(providerIdentityLeases.expiresAt, now),
        ),
      );

    const updated = await this.database
      .update(providerIdentityLeases)
      .set({
        rigId: request.rigId,
        userId: request.userId,
        leasedAt: now,
        expiresAt,
      })
      .where(
        and(
          eq(providerIdentityLeases.identity, request.identity),
          eq(providerIdentityLeases.epoch, request.epoch),
          eq(providerIdentityLeases.rigId, request.rigId),
        ),
      )
      .returning({ identity: providerIdentityLeases.identity });
    if (updated.length > 0) return true;

    const inserted = await this.database
      .insert(providerIdentityLeases)
      .values({
        identity: request.identity,
        epoch: request.epoch,
        rigId: request.rigId,
        userId: request.userId,
        leasedAt: now,
        expiresAt,
      })
      .onConflictDoNothing({
        target: [providerIdentityLeases.identity, providerIdentityLeases.epoch],
      })
      .returning({ identity: providerIdentityLeases.identity });
    return inserted.length > 0;
  }

  async release(identity: string, epoch: number, rigId: string): Promise<void> {
    await this.database
      .delete(providerIdentityLeases)
      .where(
        and(
          eq(providerIdentityLeases.identity, identity),
          eq(providerIdentityLeases.epoch, epoch),
          eq(providerIdentityLeases.rigId, rigId),
        ),
      );
  }
}

/** In-memory implementation for unit tests and single-process wiring. */
export class InMemoryAssignmentLeaseStore implements AssignmentLeaseStore {
  readonly #leases = new Map<string, { rigId: string; expiresAt: number }>();

  async acquire(request: LeaseRequest): Promise<boolean> {
    const key = `${request.epoch}:${request.identity}`;
    const existing = this.#leases.get(key);
    if (existing && existing.rigId !== request.rigId && existing.expiresAt >= request.now) {
      return false;
    }
    this.#leases.set(key, {
      rigId: request.rigId,
      expiresAt: request.now + request.ttlMs,
    });
    return true;
  }

  async release(identity: string, epoch: number, rigId: string): Promise<void> {
    const key = `${epoch}:${identity}`;
    const existing = this.#leases.get(key);
    if (existing?.rigId === rigId) {
      this.#leases.delete(key);
    }
  }
}

/**
 * Deterministic candidate order for one rig. The start offset is a stable hash
 * of the rig ID; when there are fewer identities than rigs, rigs contend for
 * the same identities in a fixed order and the losers receive no job (they
 * queue) instead of sharing an identity concurrently.
 */
export function deterministicIdentityOrder<T extends { identity: string }>(
  candidates: readonly T[],
  rigId: string,
): T[] {
  if (candidates.length === 0) return [];
  let hash = 2_166_136_261;
  for (let index = 0; index < rigId.length; index += 1) {
    hash = Math.imul(hash ^ rigId.charCodeAt(index), 16_777_619);
  }
  const start = (hash >>> 0) % candidates.length;
  return [...candidates.slice(start), ...candidates.slice(0, start)];
}

export class LeaseUnavailableError extends Error {
  constructor(message = "identity lease store unavailable") {
    super(message);
    this.name = "LeaseUnavailableError";
  }
}
