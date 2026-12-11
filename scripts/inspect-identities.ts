/** Read-only provider tree summary for assignment coverage and target planning. */
import { createProviderClient } from "../src/provider/index.ts";

const baseUrl = process.env.PROVIDER_BASE_URL;
const token = process.env.PROVIDER_TOKEN ?? process.env.PROVIDER_API_TOKEN;
if (!baseUrl || !token) throw new Error("PROVIDER_BASE_URL and PROVIDER_TOKEN are required");
const limit = Number(
  process.argv.includes("--limit") ? process.argv[process.argv.indexOf("--limit") + 1] : 180,
);
const pages = Number(
  process.argv.includes("--pages") ? process.argv[process.argv.indexOf("--pages") + 1] : 2,
);
const client = createProviderClient({ baseUrl, token, maxAttempts: 2 });

const assignments = await client.assignments();
const seeds = (assignments.data.seeds ?? [])
  .filter((seed) => seed.live && seed.shouldMineFor && seed.identity.length === 60)
  .slice(0, limit);

interface Row {
  identity: string;
  qualified: boolean;
  nodes: number;
  bestScore: number | null;
  bestShift: number | null;
}
const rows: Row[] = [];
let cursor = 0;
async function worker(): Promise<void> {
  while (true) {
    const index = cursor;
    cursor += 1;
    const seed = seeds[index];
    if (!seed) return;
    let nodes = 0;
    let bestScore: number | null = null;
    let bestShift: number | null = null;
    let pageCursor: number | undefined;
    for (let page = 0; page < pages; page += 1) {
      const response = await client.tree(
        seed.identity,
        pageCursor === undefined ? undefined : { cursor: pageCursor },
      );
      if (response.notModified) break;
      for (const node of response.data.nodes ?? []) {
        nodes += 1;
        if (
          bestScore === null ||
          node.score < bestScore ||
          (node.score === bestScore && node.shift > (bestShift ?? -1))
        ) {
          bestScore = node.score;
          bestShift = node.shift;
        }
      }
      if (response.data.nextCursor === null) break;
      pageCursor = response.data.nextCursor;
    }
    rows.push({ identity: seed.identity, qualified: seed.qualified, nodes, bestScore, bestShift });
  }
}

await Promise.all(Array.from({ length: Math.min(4, seeds.length) }, () => worker()));
rows.sort((left, right) => (left.bestScore ?? 10_000) - (right.bestScore ?? 10_000));
const buckets = { unknown: 0, below3800: 0, from3800to4000: 0, from4000to4100: 0, above4100: 0 };
for (const row of rows) {
  if (row.bestScore === null) buckets.unknown += 1;
  else if (row.bestScore < 3800) buckets.below3800 += 1;
  else if (row.bestScore < 4000) buckets.from3800to4000 += 1;
  else if (row.bestScore < 4100) buckets.from4000to4100 += 1;
  else buckets.above4100 += 1;
}
console.log(
  JSON.stringify(
    { epoch: assignments.data.epoch, total: rows.length, buckets, best: rows.slice(0, 20) },
    null,
    2,
  ),
);
