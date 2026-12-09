import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, db } from "../db/client.ts";
import { PostgresTaskArtifactStore, registerMiningRoutes } from "./artifacts.ts";
import { sha256Hex } from "./hash.ts";
import { taskArtifacts } from "./schema.ts";

const store = new PostgresTaskArtifactStore();
const inserted: string[] = [];

function app(): Hono {
  const application = new Hono();
  registerMiningRoutes(application, store);
  return application;
}

afterAll(async () => {
  for (const hash of inserted) {
    await db.delete(taskArtifacts).where(eq(taskArtifacts.sha256, hash));
  }
  await closeDatabase();
});

describe("task artifact endpoint", () => {
  it("serves content-addressed bytes with verification headers", async () => {
    const content = new TextEncoder().encode("gpp task artifact payload");
    const stored = await store.put(content);
    inserted.push(stored.sha256);
    expect(stored.sha256).toBe(sha256Hex(content));
    expect(stored.sizeBytes).toBe(content.byteLength);

    const response = await app().request(`http://localhost/v1/tasks/${stored.sha256}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(response.headers.get("Content-Length")).toBe(String(content.byteLength));
    expect(response.headers.get("X-Content-SHA256")).toBe(stored.sha256);
    expect(response.headers.get("Cache-Control")).toContain("immutable");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(content);
  });

  it("answers HEAD without a body", async () => {
    const content = new Uint8Array([1, 2, 3, 4, 5]);
    const stored = await store.put(content);
    inserted.push(stored.sha256);

    const response = await app().request(`http://localhost/v1/tasks/${stored.sha256}`, {
      method: "HEAD",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe("5");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  it("returns 404 for an unknown or malformed hash", async () => {
    const application = app();
    expect((await application.request("http://localhost/v1/tasks/deadbeef")).status).toBe(404);
    const missing = "0".repeat(64);
    expect((await application.request(`http://localhost/v1/tasks/${missing}`)).status).toBe(404);
  });

  it("never serves bytes that no longer match their address", async () => {
    const content = new Uint8Array([9, 8, 7, 6]);
    const stored = await store.put(content);
    inserted.push(stored.sha256);
    await db
      .update(taskArtifacts)
      .set({ content: new Uint8Array([0, 0, 0, 0]) })
      .where(eq(taskArtifacts.sha256, stored.sha256));

    const response = await app().request(`http://localhost/v1/tasks/${stored.sha256}`);
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("artifact_integrity_failure");
    expect(JSON.stringify(body)).not.toContain("payload");
  });

  it("is idempotent for identical content", async () => {
    const content = new TextEncoder().encode("repeatable");
    const first = await store.put(content);
    const second = await store.put(content);
    inserted.push(first.sha256);
    expect(second).toEqual(first);
  });
});
