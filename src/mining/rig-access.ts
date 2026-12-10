import { eq } from "drizzle-orm";
import { db } from "../db/client.ts";
import { user } from "../db/schema.ts";
import { rigs } from "../rigs/schema.ts";
import { hashRigToken, isRigTokenShape, rigTokenHashesEqual } from "../rigs/token.ts";

export interface BannedRigOwner {
  rigId: string;
  userId: string;
}

/**
 * Attribution probe for a credential the primary verifier just rejected.
 *
 * `authenticateRigToken` returns `null` for a banned owner so no session is
 * ever admitted. The gateway still needs to distinguish that case from an
 * unknown token to emit `AUTH_FORBIDDEN`/4001 instead of `AUTH_INVALID`. This
 * lookup never authorizes anything: it reports only that a well-formed,
 * unrevoked credential belongs to a banned account. A failure propagates and
 * the handshake fails closed.
 */
export async function resolveBannedRigOwner(token: string): Promise<BannedRigOwner | null> {
  if (!isRigTokenShape(token)) return null;
  const hash = hashRigToken(token);
  const rows = await db
    .select({
      rigId: rigs.id,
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
    row.banned !== true
  ) {
    return null;
  }
  return { rigId: row.rigId, userId: row.userId };
}
