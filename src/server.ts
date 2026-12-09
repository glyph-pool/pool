import { app } from "./app.ts";
import { reconcileAdminUsernames } from "./auth/admin.ts";
import { env } from "./config.ts";

export { app, createApp } from "./app.ts";

if (import.meta.main) {
  const promoted = await reconcileAdminUsernames();
  if (promoted > 0) {
    console.log(`granted admin to ${promoted} configured account(s)`);
  }

  const server = Bun.serve({
    port: env.PORT,
    fetch: app.fetch,
  });

  console.log(`glyph-pool listening on http://${server.hostname}:${server.port}`);
}
