import { app } from "./app.ts";
import { env } from "./config.ts";

export { app, createApp } from "./app.ts";

if (import.meta.main) {
  const server = Bun.serve({
    port: env.PORT,
    fetch: app.fetch,
  });

  console.log(`glyph-pool listening on http://${server.hostname}:${server.port}`);
}
