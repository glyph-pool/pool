/** Read-only A/B report for identity allocation and parent policy. */
import { sql } from "drizzle-orm";
import { closeDatabase, db } from "../src/db/client.ts";

const epoch = Number(process.argv[process.argv.indexOf("--epoch") + 1]);
if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("--epoch is required");

const rows = await db.execute<{
  parent_policy: string;
  allocation_policy: string;
  lane: number;
  accepted: number;
  identities: number;
  identities_below_3800: number;
  best_score: number | null;
  average_gain: string | null;
}>(sql`
  select
    p.parent_policy,
    p.allocation_policy,
    p.lane,
    count(s.id)::int as accepted,
    count(distinct p.identity)::int as identities,
    count(distinct p.identity) filter (where s.score < 3800)::int as identities_below_3800,
    min(s.score)::int as best_score,
    avg(case when j.parent_score <> 4294967295 then j.parent_score - s.score end)::text as average_gain
  from provider_job_identities p
  join shares s on s.job_id = p.job_id
  join jobs j on j.id = p.job_id
  where p.epoch = ${epoch}
    and p.allocation_policy in ('coverage','focus','cohort','explore')
    and s.status = 'accepted'
    and s.final = true
  group by p.parent_policy, p.allocation_policy, p.lane
  order by p.parent_policy, p.allocation_policy, p.lane
`);

const totals = await db.execute<{
  parent_policy: string;
  accepted: number;
  identities: number;
  best_score: number | null;
}>(sql`
  select p.parent_policy,
    count(s.id)::int as accepted,
    count(distinct p.identity)::int as identities,
    min(s.score)::int as best_score
  from provider_job_identities p
  join shares s on s.job_id = p.job_id
  where p.epoch = ${epoch}
    and p.allocation_policy in ('coverage','focus','cohort','explore')
    and s.status = 'accepted'
    and s.final = true
  group by p.parent_policy
`);

console.log(JSON.stringify({ epoch, rows, totals }, null, 2));
await closeDatabase();
