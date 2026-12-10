import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";

interface ColumnRow extends Record<string, unknown> {
  table_name: string;
  column_name: string;
  is_nullable: string;
  column_default: string | null;
}

async function columns(table: string): Promise<ColumnRow[]> {
  const result = await db.execute<ColumnRow>(sql`
    select table_name, column_name, is_nullable, column_default
    from information_schema.columns
    where table_name = ${table}
  `);
  return result as unknown as ColumnRow[];
}

describe("depth-job migration", () => {
  it("persists parent shift/depth metadata and share ratings", async () => {
    const jobColumns = new Map((await columns("jobs")).map((row) => [row.column_name, row]));
    expect(jobColumns.get("parent_shift")).toMatchObject({
      is_nullable: "NO",
      column_default: "0",
    });

    const shareColumns = new Map((await columns("shares")).map((row) => [row.column_name, row]));
    for (const column of ["shift", "parent_score", "parent_shift"]) {
      expect(shareColumns.get(column)?.is_nullable).toBe("YES");
    }

    const verdictColumns = new Map(
      (await columns("verdicts")).map((row) => [row.column_name, row]),
    );
    expect(verdictColumns.get("shift")?.is_nullable).toBe("YES");

    const mappingColumns = new Map(
      (await columns("provider_job_identities")).map((row) => [row.column_name, row]),
    );
    for (const column of [
      "parent_tick",
      "parent_index",
      "parent_shift",
      "parent_depth",
      "task_shift_limit",
      "parent_ann_sha256",
    ]) {
      expect(mappingColumns.has(column)).toBe(true);
    }

    const stateColumns = new Map(
      (await columns("provider_parent_states")).map((row) => [row.column_name, row]),
    );
    expect(stateColumns.get("issued_children")).toMatchObject({
      is_nullable: "NO",
      column_default: "0",
    });
  });

  it("keeps the durable provider event cursor table", async () => {
    const result = await db.execute(sql`
      select to_regclass('public.provider_event_cursors') as table_name
    `);
    const rows = result as unknown as { table_name: string | null }[];
    expect(rows[0]?.table_name).toBe("provider_event_cursors");
  });

  it("keeps the provider parent state table and its lookup index", async () => {
    const result = await db.execute(sql`
      select to_regclass('public.provider_parent_states') as table_name,
             to_regclass('public.provider_parent_states_identity_epoch_shift_idx') as index_name
    `);
    const rows = result as unknown as { table_name: string | null; index_name: string | null }[];
    expect(rows[0]?.table_name).toBe("provider_parent_states");
    expect(rows[0]?.index_name).toBe("provider_parent_states_identity_epoch_shift_idx");
  });

  it("guards job bounds, share solution length and the unresolved-share scan", async () => {
    const constraints = await db.execute(sql`
      select conname
      from pg_constraint
      where conname in (
        'jobs_deadline_check',
        'jobs_nonce_range_check',
        'shares_solution_size_check'
      )
      order by conname
    `);
    const names = (constraints as unknown as { conname: string }[]).map((row) => row.conname);
    expect(names).toEqual([
      "jobs_deadline_check",
      "jobs_nonce_range_check",
      "shares_solution_size_check",
    ]);

    const index = await db.execute(sql`
      select indexdef
      from pg_indexes
      where schemaname = 'public' and indexname = 'shares_unresolved_received_idx'
    `);
    const rows = index as unknown as { indexdef: string }[];
    expect(rows[0]?.indexdef).toContain("WHERE");
    expect(rows[0]?.indexdef).toContain("final = false");

    const epochIndex = await db.execute(sql`
      select to_regclass('public.jobs_epoch_idx') as index_name
    `);
    const epochRows = epochIndex as unknown as { index_name: string | null }[];
    expect(epochRows[0]?.index_name).toBe("jobs_epoch_idx");
  });
});
