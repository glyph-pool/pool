import { and, inArray, ne } from "drizzle-orm";
import { env } from "../config.ts";
import { db } from "../db/client.ts";
import { user } from "../db/schema.ts";

const adminUsernames = new Set(env.ADMIN_USERNAMES);

/** True when a normalized username is listed in `ADMIN_USERNAMES`. */
export function isBootstrapAdmin(username: unknown): boolean {
  return typeof username === "string" && adminUsernames.has(username.trim().toLowerCase());
}

/**
 * Grant admin to existing accounts listed in `ADMIN_USERNAMES`.
 *
 * Creation is covered by the better-auth user hook; this reconciles accounts
 * that existed before the configuration was applied. It only promotes, so a
 * second run changes no rows and removes no admin.
 */
export async function reconcileAdminUsernames(): Promise<number> {
  if (adminUsernames.size === 0) {
    return 0;
  }

  const updated = await db
    .update(user)
    .set({ role: "admin", updatedAt: new Date() })
    .where(and(inArray(user.username, [...adminUsernames]), ne(user.role, "admin")))
    .returning({ id: user.id });

  return updated.length;
}
