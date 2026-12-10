import { and, eq, isNull, notExists } from "drizzle-orm";
import { db } from "../db/client.ts";
import { user } from "../db/schema.ts";
import { rigs } from "./schema.ts";
import { hashRigToken, isRigTokenShape, rigTokenHashesEqual } from "./token.ts";

export interface RigIdentity {
  rigId: string;
  userId: string;
}

/**
 * Resolve a miner-presented rig credential.
 *
 * This is the only miner authentication path: it never reads a browser
 * session, cookie, or bearer header. A successful call updates `last_seen_at`
 * and returns the owning user so the caller can scope jobs and accounting.
 * Unknown, malformed, revoked, or concurrently revoked credentials return
 * `null`; the credential itself is never logged.
 */
export async function authenticateRigToken(token: string): Promise<RigIdentity | null> {
  if (!isRigTokenShape(token)) {
    return null;
  }

  const hash = hashRigToken(token);
  const rows = await db
    .select({
      id: rigs.id,
      userId: rigs.userId,
      tokenHash: rigs.tokenHash,
      revokedAt: rigs.revokedAt,
      banned: user.banned,
    })
    .from(rigs)
    .innerJoin(user, eq(user.id, rigs.userId))
    .where(eq(rigs.tokenHash, hash))
    .limit(1);

  const row = rows[0];
  if (
    !row ||
    !rigTokenHashesEqual(row.tokenHash, hash) ||
    row.revokedAt !== null ||
    row.banned === true
  ) {
    return null;
  }

  // Re-check revocation in the same statement that records activity; a
  // concurrent revoke between SELECT and UPDATE must not authenticate.
  const updated = await db
    .update(rigs)
    .set({ lastSeenAt: new Date() })
    .where(
      and(
        eq(rigs.id, row.id),
        isNull(rigs.revokedAt),
        notExists(
          db
            .select({ id: user.id })
            .from(user)
            .where(and(eq(user.id, row.userId), eq(user.banned, true))),
        ),
      ),
    )
    .returning({ id: rigs.id });

  if (updated.length === 0) {
    return null;
  }

  return { rigId: row.id, userId: row.userId };
}
