import { describe, expect, it } from "vitest";
import { expectedMigrations, migrationsAreCurrent } from "../src/readiness.ts";

describe("migration readiness", () => {
  it("accepts exactly the committed journal", () => {
    expect(expectedMigrations.length).toBeGreaterThan(0);
    expect(migrationsAreCurrent(expectedMigrations, [...expectedMigrations])).toBe(true);
  });

  it("rejects a pending or extra migration", () => {
    const latest = expectedMigrations.at(-1);
    if (latest === undefined) {
      throw new Error("journal must have at least one migration");
    }

    expect(migrationsAreCurrent(expectedMigrations, expectedMigrations.slice(0, -1))).toBe(false);
    expect(migrationsAreCurrent(expectedMigrations, [...expectedMigrations, latest + 1])).toBe(
      false,
    );
  });
});
