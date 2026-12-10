# EGM Lite — provider SSE in the job/runtime loop, metrics families

Scope: `pool` only. Assigned slice; no protocol or schema contract change except one additive cursor table.

## Checklist

- [x] Contract read: `docs/PROVIDER.md` §6 (cursor, reconnect, resync), `docs/JOBS.md` §1–2,
  `docs/ARCHITECTURE.md` provider-feed gap, `.github/docs/designs/slice-4-mining.md`
  (persistence: store the provider event cursor), `docs/OPERATIONS.md` §5 target metrics.
- [x] Existing code audited: `src/provider/sse.ts` (reconnect/cursor owner), `src/jobs/runtime.ts`
  (starts only the submission loop), `src/jobs/provider-source.ts` (poll-gated refresh),
  `src/runtime/{mining,status}.ts`, `src/observability/metrics.ts`, `src/app.ts` `/metrics`.
- [x] Design:
  - One `ProviderEventFeed` per process. It owns no reconnection logic; `AntEventStream` does.
  - `onConnect` added to the client so reconnects are counted from accepted streams, not guessed.
  - Cursor is written after subscribers apply an event and after all cursor writes are serialized;
    resync clears it. `provider_event_cursors(feed PK, cursor, updated_at)` is the durable row.
  - Subscribers are bounded (default 8) and awaited in order; unknown events share the same chain.
  - Phase/anchor events call `ProviderJobSource.requestRefresh()` (bypasses the poll interval,
    keeps stale-grace state) and `gateway.refreshSessions()`.
  - SSE failure is never fatal: the job source keeps polling; runtime status/metrics report the feed
    as degraded and the process stays active.
- [x] Metrics: real provider SSE events/errors/reconnects/resyncs/cursor errors; provider call
  latency/outcome/error counters via a client proxy; assignment age from `lastFetchedAt()`; WS
  sessions/pending/received/backpressure from `gateway.stats()`; ledger transaction/imbalance/
  duplicate-key gauges (60 s cached integrity sweep); payout request/pending gauges. Missing sources
  omit their family; no fabricated zeros.
- [x] Out of scope: job source decision logic (PoolJobs added only `requestRefresh`/`lastFetchedAt`);
  gateway internals (PoolGateway added `stats()`); scorer-client and job-loop counters remain
  documented targets.

## Verification

`bun run typecheck`, `bunx biome check` on changed files,
`bunx vitest run test/jobs test/runtime test/metrics.test.ts test/provider`, `bun run db:check`.
