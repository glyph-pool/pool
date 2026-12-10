import { describe, expect, it } from "vitest";
import { checkMigrations } from "../../scripts/check-migrations.ts";

describe("drizzle migrations", () => {
  it("form a complete history matching the current schema", async () => {
    await expect(checkMigrations()).resolves.toBeUndefined();
  });
});
