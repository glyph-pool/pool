import { app } from "./app.ts";
import { reconcileAdminUserIds } from "./auth/admin.ts";
import { env } from "./config.ts";
import { assertDatabaseReachable } from "./readiness.ts";

export { app, createApp } from "./app.ts";

if (import.meta.main) {
  // Fail closed: never start serving traffic against an unreachable database.
  await assertDatabaseReachable();

  const promoted = await reconcileAdminUserIds();
  if (promoted > 0) {
    console.log(`granted admin to ${promoted} configured user ID(s)`);
  }

  const server = Bun.serve({
    port: env.PORT,
    fetch: app.fetch,
  });

  console.log(`glyph-pool listening on http://${server.hostname}:${server.port}`);
}
