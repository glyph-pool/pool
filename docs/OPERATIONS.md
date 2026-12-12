> **Current (2026-12-12):** the simplified pipeline in `designs/pool-simplification/design_draft.md` is authoritative. The v2 design is archived history; the ported engine is removed.

# Operations

Status: implemented as a single Bun/Hono service. The production target is the origin VPS; no
production deployment exists yet. Infrastructure items marked target (Durable Objects, R2 artifact
delivery) are not live.

## 1. Image and deployment

- One multi-stage image (`Dockerfile`): dependency stage installs from `bun.lock` with
  `--frozen-lockfile --production`; runtime is `oven/bun:1.4-slim`, runs as `bun`, exposes 4000 and
  has an HTTP health check.
- The runtime image runs one entrypoint, `bun run start` (`src/server.ts`), which serves HTTP,
  upgrades `/gpp/v1`, runs the in-process submission worker, and owns the ledger routes. There is no
  separate `worker` command.
- The same Dockerfile exposes a `migrator` target that includes `drizzle-kit`; it is run once per
  release and never serves traffic.
- Images are tagged by git SHA and deployed by digest. Tags such as `latest` are never deployed.
- No secret, `.env`, token or provider credential is baked into the image.
- Compose lives in `infra` and references this repo with `${POOL_CONTEXT:-../pool}`; run from the
  `infra` checkout:

  ```sh
  docker compose --env-file .env -f compose.yaml up -d --build
  docker compose --env-file .env -f compose.yaml ps
  docker compose --env-file .env -f compose.yaml logs -f pool
  ```

- Local Compose ingress is Cloudflare Tunnel (optional `tunnel` profile) → Caddy → `web:3000` /
  `api:4000`. Production has no origin Caddy: the web is a Cloudflare Worker and the API is reached
  through a Tunnel hostname to `127.0.0.1:4000`. Postgres, Redis and scorer are never public.
- The root filesystem is read-only where possible; `/tmp` and the Bun cache are mounted writable.
  The container drops all capabilities.

## 2. Startup and configuration

`src/config.ts` validates the environment with Zod at boot and exits non-zero on any missing or
malformed required value. `src/config.ts` is the only consumer; keys outside its schema are ignored
even when present in `.env.example`. Required in production:

`DATABASE_URL`, `REDIS_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `WEB_ORIGIN`,
`PUBLIC_API_BASE_URL`, and a coherent `TURNSTILE_SECRET_KEY`/`TURNSTILE_SITE_KEY` pair unless
`TURNSTILE_OPT_OUT=true`. Empty values and shipped placeholders (`change-me*`, `replace-with*`,
`<...>`) are rejected. `DATABASE_URL`, `BETTER_AUTH_URL` and `BETTER_AUTH_SECRET` are required in
every environment.

`PUBLIC_API_BASE_URL` is the public API origin (HTTPS in production, no path/query/fragment) used
only to build immutable `GET /v1/tasks/:sha256` URLs. It must not be the provider host; compose maps
it from `API_ORIGIN`.

Optional: `PORT=4000`, `DATABASE_POOL_MAX=10`, `COOKIE_DOMAIN` (empty preferred),
`ADMIN_USER_IDS`, `TRUSTED_PROXY_CIDRS`, `SCORER_TIMEOUT_MS=20000`, `SCORER_READY_TIMEOUT_MS=2000`,
`SCORER_READY_CACHE_MS=5000`, `MINING_UNCOMMITTED_TIMEOUT_MS=3600000`, `SHARE_QUEUE_CONCURRENCY=2`,
`JOB_TTL_MS=600000`, and `METRICS_TOKEN` (unset means `/metrics` returns `404`). The share queue is
Postgres; Redis is still required for auth rate limiting.

`HOST`, `LOG_LEVEL`, `SESSION_TTL_SECONDS`, `PROVIDER_TENANT_ID`,
`PROVIDER_REQUEST_TIMEOUT_MS`, `PROVIDER_ASSIGNMENT_POLL_MS`, `PROVIDER_SSE_RETRY_MS`,
`GLYPH_CACHE_TTL_SECONDS`, `R2_*`, `PAYOUT_SIGNER_*` and `OTEL_*` appear in `.env.example` or
Compose but are **not read** by this runtime. Provider client and job-source timing currently use
code defaults (10 s request timeout, 6 retries, 5 s snapshot refresh, 30 s stale grace).

`GLYPH_API_URL` is read: when set, `GET /v1/public/stats` may include a cached `network` section.
The client is read-only, uses fixed per-endpoint TTLs (not `GLYPH_CACHE_TTL_SECONDS`), and an
unset URL disables all Glyph requests. See [GLYPH.md](GLYPH.md).

Startup order:

1. validate config and fail closed if Postgres is unreachable;
2. fail closed unless the committed migration journal is fully applied;
3. reconcile configured admin user IDs;
4. build the mining runtime/gateway (`src/runtime`); without provider, scorer, and
   `PUBLIC_API_BASE_URL` it stays explicitly degraded rather than fabricating jobs;
5. start the HTTP/WS server; the same listener serves normal HTTP through Hono and upgrades
   `/gpp/v1` / `/v1/ws`;
6. `/readyz` verifies Postgres, the committed migration journal, and Redis when configured; fail
   readiness on any mismatch. Provider/scorer degradation does not fail readiness;
7. the submission worker runs until SIGTERM/SIGINT, which stops it, closes sessions, and closes
   Postgres.

The API must not run migrations automatically. A one-shot migration job runs before the rollout:

```sh
docker build --target migrator -t glyph-pool/pool-migrator:<sha> .
docker run --rm --env-file .env glyph-pool/pool-migrator:<sha>
```

## 3. Migrations

```sh
bun run db:generate     # after editing src/db/schema.ts
bun run db:check        # fail if committed migrations drift from the schema
bun run db:migrate      # apply in a controlled environment
```

- Generated SQL under `drizzle/` is reviewed and committed. Never edit applied migration files. The
  `db:check` gate (also `test/db/migrations.test.ts`) verifies the journal, snapshot chain and that
  the schema generates no extra migration.
- Use expand/contract: add nullable columns and indexes concurrently; backfill in batches; switch
  reads; enforce constraints in a later release.
- Before a production migration: take a fresh backup, verify restore capability, estimate lock time,
  and run against a staging clone.
- Migration job must complete before new API replicas become ready. On failure, stop the rollout and
  roll back the application; migrations are forward-only.
- Financial tables are never dropped or rewritten in place. Use a new table plus a verified copy.

## 4. Health and readiness

| Endpoint | Purpose | Dependencies |
| --- | --- | --- |
| `GET /healthz` | Liveness | None; must always return 200 while the process runs |
| `GET /readyz` | Readiness | Postgres, committed migration journal, and Redis when configured |

- Compose/Kubernetes liveness uses `/healthz`; Docker and compose healthchecks use `/readyz`.
- The process fails closed at startup if Postgres is unreachable.
- During provider degradation the API stays ready: miners keep sessions, public pages serve cached
  data, and new work is paused. `/v1/public/status` and `/v1/admin/overview` expose
  `mining.mode` plus provider/scorer component states; the public projection omits reasons and
  configured values.
- If Postgres or Redis is down, readiness fails and the edge stops routing new traffic. Existing WS
  sessions are closed with `1013`/`4009` after a drain period.
- A failed liveness check restarts the container; a failed readiness check does not.

## 5. Metrics and alerting

`GET /metrics` requires `Authorization: Bearer $METRICS_TOKEN`, is reachable only on the private
network, and returns Prometheus text. The edge must not expose it. When `METRICS_TOKEN` is empty or
the bearer token does not match, the endpoint returns `404` exactly like an unknown route.

Implemented today: process/build gauges, HTTP request counter and latency histogram keyed by matched
route template, readiness gauges, mining runtime mode/component gauges, current-epoch job, share and
qualified-identity gauges, provider SSE state/reconnect/error counters, provider call latency and
outcome counters, provider assignment age, WS session/inflight/backpressure gauges, ledger
transaction/integrity gauges, and payout request/pending gauges. Scorer-client and job-loop counters
are still targets; nothing is fabricated as a zero — a family is absent until its source observed it.

```sh
curl -fsS -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:4000/metrics
curl -fsS http://127.0.0.1:4000/readyz
curl -fsS http://127.0.0.1:4000/v1/public/status
```

Ledger integrity is an admin endpoint. A `200` means every transaction balances and no idempotency
key is duplicated; `409` means an imbalance or duplicate must be investigated before payouts:

```sh
curl -fsS --cookie "$ADMIN_SESSION_COOKIE" \
  http://127.0.0.1:4000/v1/admin/accounting/integrity
```

Target metric groups:

| Group | Examples |
| --- | --- |
| HTTP | `glyph_pool_http_requests_total`, `glyph_pool_http_request_duration_seconds` |
| WS | `glyph_pool_ws_sessions`, `glyph_pool_ws_shares_received`, `glyph_pool_ws_pending_shares`, `glyph_pool_ws_backpressure_events` |
| Share queue | `glyph_pool_share_queue_depth{state}`, `glyph_pool_share_queue_tasks{state}`, `glyph_pool_share_queue_errors`; Postgres table `share_queue` claimed with `FOR UPDATE SKIP LOCKED` |
| Provider | `glyph_pool_provider_request_duration_seconds`, `glyph_pool_provider_requests_total`, `glyph_pool_provider_errors_total`, `glyph_pool_provider_assignment_age_seconds`, `glyph_pool_provider_sse_events_total`, `glyph_pool_provider_sse_errors_total`, `glyph_pool_provider_sse_reconnects_total` |
| Scorer | `glyph_pool_scorer_requests_total`, `glyph_pool_scorer_duration_seconds`, `glyph_pool_scorer_failures_total` |
| Ledger | `glyph_pool_ledger_transactions`, `glyph_pool_ledger_imbalance` (must be 0), `glyph_pool_ledger_duplicate_idempotency_keys` (must be 0) |
| Payouts | `glyph_pool_payout_requests{status}`, `glyph_pool_payout_pending_requests`, `glyph_pool_payout_pending_amount` |
| Jobs | `glyph_pool_job_runs_total`, `glyph_pool_job_duration_seconds`, `glyph_pool_job_last_success_timestamp` |

Alert immediately on: `ledger_imbalance != 0`, `reconciliation_variance != 0`, provider auth errors,
circuit open for more than 5 minutes, assignment age over two poll intervals, scorer failure rate
above 1%, no successful epoch close, payout signer failures, and database replication lag or disk
above 80%.

OpenTelemetry tracing and pino logging are not implemented; `@opentelemetry/api` and `pino` are
declared dependencies but no spans or pino logger are wired. Logs are structured JSON on stdout
(`{level,event,...}`) and must never contain tokens, solutions, ANN bodies, cookies or provider URLs
with query strings.

## 6. Backups and disaster recovery

- Postgres: daily base backup plus continuous WAL archiving to R2, encrypted at rest and in transit.
  Target RPO ≤ 5 minutes, RTO ≤ 2 hours, verified by a monthly restore drill into an isolated
  environment. The current repository ships `make backup` (logical `pg_dump -Fc`); WAL archiving is
  an infrastructure target, not implemented here.
- Redis is a cache/coordination layer and is not backed up as a source of truth. Losing it logs out
  sessions and clears rate limits; Postgres state remains authoritative. Session loss is acceptable
  and users re-authenticate.
- R2 versioning/object lock protects ledger roots, receipts and backups from deletion.
- Secrets are backed up in the secret manager, never in the database or image.
- Restore validation includes: schema migration version, ledger imbalance check, epoch root
  recomputation for the last closed epoch, and a login smoke test.
- Runbooks live with the infra repo; this document defines the pool-specific expectations.

## 7. Release and rollback

1. Build image from a clean checkout, run `bun install --frozen-lockfile`, `bun run typecheck`,
   `bun run lint`, `bun run test`.
2. Run the migration job if the release includes schema changes.
3. Deploy one API replica, verify `/readyz`, `/v1/public/status` and a WS handshake.
4. Roll the rest. The submission worker runs inside the API process; leases and the durable journal
   make a restart safe. Old instances drain before exit.
5. Rollback uses the previous image digest. Application rollback is safe only if the migration was
   expand-only; otherwise roll forward.

Draining: stop accepting new WS sessions, send `close` 1001/4009 with `reconnectAfterMs`, wait for
inflight shares to settle or time out, then stop the process. SIGTERM triggers the same path with a
30 s grace period.

## 8. Provider outage runbook

**Symptoms:** provider 5xx/timeouts, circuit open, SSE reconnects, assignment age > 60 s, failing
share submissions, epoch phase frozen.

1. **Confirm** with `GET /status` and `GET /tenant/status` from an operator host. Check the
   provider's status page and our error rate; distinguish provider outage from network/DNS and from
   credential expiry (401/403).
2. **Protect accounting.** Do not credit pending shares. Do not invent jobs, anchors or verdicts.
   The pool keeps existing shares and retries with the same idempotency keys and dedup references.
3. **Contain.** Stop issuing new jobs after two missed assignment polls. Send `BACKPRESSURE`/`4010`
   to miners rather than accepting work that may be unverifiable. Keep sessions alive where
   possible; close with `PROVIDER_UNAVAILABLE` (4010) when no work can be issued.
4. **Check SSE.** If disconnected, verify `Last-Event-ID` reconnect and cursor persistence. Force a
   full context resync on 400/410 or cursor gap. Do not promote stale context to a new job.
5. **Scorer/DB stay healthy.** Continue accepting only work that can be durably stored and later
   submitted; if the provider's epoch may end before submission, reject with backpressure instead.
6. **Communicate.** Update the public status field (`degraded`), post an incident note with affected
   epochs and ETA if known. Never publish speculative payouts.
7. **Recover.** On provider return: resume assignment polling, run the verdict reconciliation sweep
   (`solutions/{dedupId}`), resolve every `submitted`/`submit_failed` share, verify balance, then
   resume jobs. Run the epoch close only after reconciliation is clean.
8. **Post-incident.** Reconcile the external settlement statement, provider verdicts, ledger and
   receipts; document unresolved shares and next-epoch adjustments; add a regression test or alert
   for the detected gap.

If credential expiry is the cause: rotate `PROVIDER_API_TOKEN` from the secret store, restart the
provider client, verify `200`, then follow recovery. Never disable TLS verification or paste a token
into logs/tickets.

## 9. Other runbooks

| Failure | Action |
| --- | --- |
| Scorer down | Write no share rows; return retryable `SCORER_UNAVAILABLE`; apply backpressure; never submit unscored shares; page scorer owner |
| Postgres down/failover | API readiness fails; WS drains; no in-memory credit; verify replication and migration version after failover |
| Redis down | Auth fails closed; readiness fails; restore Redis; sessions re-established |
| Signer/KMS down | Payout stays approved; retry idempotently; never hand-sign or export a key |
| Reconciliation variance | Freeze payouts, preserve data, compare provider balance/attestations, open an incident |
| Ledger root mismatch | Stop epoch settlement, recompute from stored entries read-only, escalate |
| Suspected token leak | Revoke sessions/provider token, rotate secrets, audit access, notify if funds at risk |
| Disk pressure | Increase volume, prune logs, verify WAL archiving, do not delete ledger/backups |
| Certificate/tunnel issue | Check Cloudflare Tunnel and Caddy; API stays internal-ready; renew certs |

## 10. Routine maintenance

- Daily: check error budget, provider latency, unresolved shares, epoch closure, backup success.
- Weekly: review audit events, failed logins, payout receipts, dependency advisories.
- Monthly: restore drill, key/credential age review, access review, capacity forecast.
- Quarterly: provider capability review, protocol compatibility matrix, incident exercise.
- Postgres: autovacuum monitoring, index bloat, partition/retention jobs for shares and audit events.
- Never run ad-hoc SQL that mutates financial rows. Read-only investigation is allowed; corrections
  go through ledger transactions.
