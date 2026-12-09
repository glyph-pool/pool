import { eq } from "drizzle-orm";
import type { Context, Env, Hono } from "hono";
import { db } from "../db/client.ts";
import { GPP_ALIAS_PATH, GPP_PATH } from "../protocol/constants.ts";
import { sha256Hex } from "./hash.ts";
import { taskArtifacts } from "./schema.ts";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export class ArtifactIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactIntegrityError";
  }
}

export interface StoredArtifact {
  sha256: string;
  sizeBytes: number;
  content: Uint8Array;
}

export interface TaskArtifactStore {
  put(content: Uint8Array): Promise<{ sha256: string; sizeBytes: number }>;
  get(sha256: string): Promise<StoredArtifact | null>;
}

export function taskArtifactPath(sha256: string): string {
  return `/v1/tasks/${sha256}`;
}

/**
 * Durable, content-addressed artifact storage. Bytes are re-verified on every
 * read: a row whose content or length no longer matches its address is never
 * served, because a miner must never fetch an artifact it cannot trust.
 */
export class PostgresTaskArtifactStore implements TaskArtifactStore {
  async put(content: Uint8Array): Promise<{ sha256: string; sizeBytes: number }> {
    if (content.byteLength === 0) {
      throw new ArtifactIntegrityError("task artifacts must not be empty");
    }
    const sha256 = sha256Hex(content);
    await db
      .insert(taskArtifacts)
      .values({ sha256, sizeBytes: content.byteLength, content })
      .onConflictDoNothing({ target: taskArtifacts.sha256 });

    const rows = await db
      .select({ sizeBytes: taskArtifacts.sizeBytes })
      .from(taskArtifacts)
      .where(eq(taskArtifacts.sha256, sha256))
      .limit(1);
    const row = rows[0];
    if (!row || row.sizeBytes !== content.byteLength) {
      throw new ArtifactIntegrityError(`artifact ${sha256} could not be stored faithfully`);
    }
    return { sha256, sizeBytes: content.byteLength };
  }

  async get(sha256: string): Promise<StoredArtifact | null> {
    if (!SHA256_HEX.test(sha256)) return null;
    const rows = await db
      .select()
      .from(taskArtifacts)
      .where(eq(taskArtifacts.sha256, sha256))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    if (row.sizeBytes !== row.content.byteLength || sha256Hex(row.content) !== sha256) {
      throw new ArtifactIntegrityError(`artifact ${sha256} failed hash/size verification`);
    }
    return { sha256, sizeBytes: row.sizeBytes, content: row.content };
  }
}

export const taskArtifactStore = new PostgresTaskArtifactStore();

function upgradeRequired(): Response {
  return new Response(
    JSON.stringify({
      error: "upgrade_required",
      detail: "GPP/1 uses a WebSocket upgrade on this path.",
    }),
    {
      status: 426,
      headers: {
        "Content-Type": "application/problem+json",
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Cache-Control": "no-store",
      },
    },
  );
}

/**
 * Registers the mining HTTP surface. WebSocket upgrades are handled by
 * `MiningGateway.handleUpgrade` from the server entrypoint, not by Hono.
 */
export function registerMiningRoutes<E extends Env>(
  app: Hono<E>,
  store: TaskArtifactStore = taskArtifactStore,
): void {
  const serve = async (hash: string, headOnly: boolean): Promise<Response> => {
    let artifact: StoredArtifact | null;
    try {
      artifact = await store.get(hash.toLowerCase());
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "task_artifact_integrity_failure",
          sha256: hash,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return Response.json({ error: "artifact_integrity_failure" }, { status: 500 });
    }

    if (!artifact) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    const headers = new Headers({
      "Content-Type": "application/octet-stream",
      "Content-Length": String(artifact.sizeBytes),
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-SHA256": artifact.sha256,
      ETag: `"sha256-${artifact.sha256}"`,
    });
    if (headOnly) {
      return new Response(null, { status: 200, headers });
    }
    return new Response(artifact.content, { status: 200, headers });
  };

  const handler = (c: Context<E>) => serve(c.req.param("hash") ?? "", c.req.method === "HEAD");
  app.get("/v1/tasks/:hash", handler);
  app.on("HEAD", "/v1/tasks/:hash", handler);
  app.get(GPP_PATH, () => upgradeRequired());
  app.get(GPP_ALIAS_PATH, () => upgradeRequired());
}
