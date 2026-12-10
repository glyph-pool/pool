import { app } from "./app.ts";
import { reconcileAdminUserIds } from "./auth/admin.ts";
import { env } from "./config.ts";
import { closeDatabase } from "./db/client.ts";
import { MAX_FRAME_BYTES } from "./protocol/constants.ts";
import { assertDatabaseReachable, checkReadiness } from "./readiness.ts";
import { createMiningRuntime } from "./runtime/mining.ts";
import { createServerFetch } from "./runtime/server.ts";
import { resetMiningRuntimeStatus } from "./runtime/status.ts";

export { app, createApp } from "./app.ts";

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

if (import.meta.main) {
  // Fail closed: never start serving traffic against an unreachable database or
  // a schema behind the committed migration journal.
  await assertDatabaseReachable();
  const readiness = await checkReadiness();
  if (readiness.checks.database !== "ok" || readiness.checks.migrations !== "ok") {
    throw new Error(
      `database is not ready to serve (database=${readiness.checks.database}, migrations=${readiness.checks.migrations})`,
    );
  }

  const promoted = await reconcileAdminUserIds();
  if (promoted > 0) {
    console.log(`granted admin to ${promoted} configured user ID(s)`);
  }

  // Runtime/gateway before the listener: sessions and the submission worker are
  // wired before the first miner can connect. An incomplete provider/scorer
  // configuration keeps the HTTP API up in an explicit degraded state.
  resetMiningRuntimeStatus();
  const runtime = createMiningRuntime();
  runtime.start();

  const server = Bun.serve({
    port: env.PORT,
    fetch: createServerFetch((request) => app.fetch(request), runtime.gateway),
    websocket: {
      ...runtime.gateway.websocket,
      // Bind the runtime cap before Bun buffers a frame, not after decode:
      // GPP/1 forbids anything above MAX_FRAME_BYTES even pre-handshake.
      maxPayloadLength: MAX_FRAME_BYTES,
      backpressureLimit: MAX_FRAME_BYTES * 4,
      closeOnBackpressureLimit: true,
    },
  });

  log("glyph_pool_listening", {
    port: server.port,
    hostname: server.hostname,
    environment: env.NODE_ENV,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("glyph_pool_shutdown", { signal });
    runtime.stop();
    try {
      await server.stop(true);
    } finally {
      await closeDatabase();
    }
  };

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      void shutdown(signal).finally(() => process.exit(0));
    });
  }
}
