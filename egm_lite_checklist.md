# EGM Lite — pool metrics endpoint and admin mining observability

Scope: `pool` only. Files: `src/observability/metrics.ts` (new), `src/mining/admin.ts`,
`src/app.ts`, `src/config.ts`, `docs/API.md`, `docs/OPERATIONS.md`, tests under `test/`.

## Checklist

- [x] Contract read: `docs/API.md` §10 (`GET /metrics`, bearer `METRICS_TOKEN`, 404 otherwise,
  Prometheus text), `docs/OPERATIONS.md` §5, `infra/docs/OBSERVABILITY.md`, web
  `src/components/features/ops/mining.ts` (`/v1/admin/mining/overview` shape).
- [x] Existing code audited: `/healthz`, `/readyz`, `/v1/public/status`, `/v1/admin/overview`,
  `runtime/status.ts`, `runtime/mining.ts`, `mining/admin.ts`, `mining/gateway.ts`, `config.ts`.
- [x] Admin mining overview route already existed uncommitted; keep its shape (it matches web
  parser) and add the missing tests/docs. Extend it with an exact `qualifiedIdentities` count
  (the list is capped at 200 rows, so deriving the count from the list under-reports).
- [x] `/metrics` fails closed: no `METRICS_TOKEN` or wrong bearer → same 404 as an unknown route.
  Token comparison is SHA-256 + `timingSafeEqual` so length never leaks.
- [x] Metrics: process (`up`, uptime, start time, RSS/heap), HTTP counter + histogram keyed by
  method, Hono matched route template and status (no raw paths), readiness (`ready`,
  per-check ok), mining runtime (mode/provider/scorer/gateway, reasons), current-epoch mining
  state (jobs, shares by status, qualified identities). Dynamic gauges are rendered fresh per
  scrape, so label changes never leave stale series.
- [x] Bounded cardinality: route templates, fixed status/reason strings, one epoch label. No
  identity, user, share, nonce or provider IDs.
- [x] Out of scope (other owners): WS session gauge, provider/scorer/ledger/payout/job-loop
  counters. Documented as remaining instrumentation rather than fabricated zeros.
- [x] Tests: token comparison unit cases; endpoint 404/200/content-type/format; HTTP counter and
  histogram; DB-backed `readMiningMetrics` + admin overview progress/identity/score shapes.

## Verification

`bun run typecheck`, `bunx biome check src/app.ts src/config.ts src/mining/admin.ts
src/observability test/metrics.test.ts test/mining/admin.test.ts`,
`bunx vitest run test/metrics.test.ts test/mining/admin.test.ts test/overview.test.ts`.
