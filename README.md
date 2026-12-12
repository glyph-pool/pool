# Glyph Pool — pool service

Backend for **Glyph Pool**, a community mining pool for Qubic L1. This repository owns the public
API, the GPP/1 WebSocket gateway, authentication, share intake, scoring orchestration, the
double-entry ledger, epoch settlement and payouts.

- Runtime: Bun 1.4+, TypeScript strict, Hono
- Data: PostgreSQL 17 (Drizzle), Redis 7
- Protocol: GPP/1 over WSS, MessagePack, defined in the separate [`protocol`](https://github.com/glyph-pool/protocol) repo
- Scoring: native C++ scorer service (`scorer`, port 4100), HTTP mode
- Auth: better-auth 1.7.x, username + password, same-origin cookie for the browser; GPP miners use opaque rig tokens
- Domain: `https://api.pool.glyphq.org`; web `https://pool.glyphq.org`

## Status: implemented single-instance runtime

The runtime in `src/server.ts` is one Bun/Hono process. It serves HTTP through Hono, upgrades
`/gpp/v1` (alias `/v1/ws`) before Hono, and runs the provider job/submission worker in-process.
Implemented surfaces:

- configuration validation, the Drizzle schema and committed migrations, readiness gates;
- better-auth username/password sessions and Redis-backed auth rate limiting;
- rig credentials (`/v1/rigs`), opaque `gpr_...` tokens, rotation and revocation;
- GPP/1 handshake, resume, epoch/job/difficulty pushes, share intake, verdicts, credit snapshots,
  hashrate reports and backpressure;
- task artifacts: `glyph-task-v1` bundles stored in Postgres, served by `GET|HEAD /v1/tasks/:sha256`
  with content verification on every read;
- provider job projection (depth-aware parents, identity leases, persisted job snapshots) and an
  exactly-once provider submission worker;
- pool-side share re-scoring over the scorer HTTP service, with fail-closed behaviour when the
  scorer is unavailable;
- the double-entry ledger, confirmed-share credits, external settlement import, deterministic
  distribution, withdrawal requests, admin approval/paid recording and audit/integrity routes;
- admin overview and admin mining overview, plus `/healthz`, `/readyz`, the bearer-protected
  Prometheus `/metrics` scrape, `/v1/public/status`, `/v1/public/stats` and `/openapi.json`;
- a read-only Glyph API client (`src/glyph`) with TTL caching, stale fallback, ETags, timeouts,
  a circuit breaker and typed errors; public stats include cached network context when configured.

Remaining gaps (verified against `src/`):

- `/metrics` is implemented, but there are no pino/OpenTelemetry spans: logs are JSON on stdout.
- Public epochs/leaderboard routes and the `/v1/me/miners*` routes are targets; rigs are the only
  miner credential surface today. `GET /v1/public/stats` reports persisted pool aggregates only.
- Task artifacts live in Postgres. R2 delivery, Durable Objects/Cloudflare Worker hosting, an
  isolated payout signer and automated transfers are not implemented here.
- Session/resume state is per-process, so the gateway assumes one pool instance. Payout approval
  does not yet enforce a fresh step-up check.
- Provider tuning variables such as `PROVIDER_ASSIGNMENT_POLL_MS`, `PROVIDER_SSE_RETRY_MS`, R2,
  OTel and payout-signer variables are present in `.env.example` but are not consumed by
  `src/config.ts`; extra environment keys are ignored.
- WS/provider-client/scorer-client/ledger/payout metric families are not emitted yet; the metrics
  endpoint exposes only process, HTTP, readiness, mining-runtime and current-epoch aggregates.

## Layout

```text
pool/
├── src/
│   ├── app.ts          Hono app, route groups, middleware
│   ├── server.ts       Bun serve entrypoint and process lifecycle
│   ├── runtime/        mining runtime composition, HTTP/WS dispatch, status registry
│   ├── auth/           better-auth instance, admin bootstrap, Redis rate limits
│   ├── config.ts       Zod environment validation
│   ├── db/             Drizzle client and schema
│   ├── jobs/           provider job source, identity leases, submission worker, artifacts
│   ├── ledger/         double-entry postings, balances, settlement, payouts, audit
│   ├── mining/         GPP gateway, stores, job/share/verdict model, artifact HTTP route
│   ├── protocol/       GPP/1 codec, validation, ids, errors, constants
│   ├── provider/       provider HTTP/SSE client, retries, ETag, dedup
│   ├── rigs/           rig credentials, browser routes, Postgres rate limits
│   ├── scoring/        scorer HTTP client, canonical task descriptor, share scoring
│   ├── api/            OpenAPI document, public stats and optional network projection
│   ├── glyph/          read-only Glyph API client (cached, typed, GET only)
│   ├── observability/  Prometheus metrics registry and `/metrics` rendering
│   └── payouts/        placeholder; payout logic lives in src/ledger
├── docs/               architecture and contracts
├── drizzle/            generated SQL migrations and journal
├── Dockerfile          runtime and one-shot `migrator` target
└── .github/workflows/ci.yml
```

## Commands

```sh
bun install
bun run dev          # bun --watch src/server.ts
bun run start        # bun src/server.ts
bun run typecheck    # tsc --noEmit
bun run check        # biome check .
bun run lint         # biome lint .
bun run format       # biome format --write .
bun run db:generate  # drizzle-kit generate
bun run db:check     # verify migrations match the schema
bun run db:migrate   # drizzle-kit migrate

# Tests need a reachable Postgres with the committed migrations applied.
DATABASE_URL='postgres://glyph:glyph@127.0.0.1:5432/glyph_pool' bun run db:migrate
DATABASE_URL='postgres://glyph:glyph@127.0.0.1:5432/glyph_pool' bun run test
```

No npm, no Node. The lockfile is `bun.lock` and is committed.

Startup fails closed when Postgres is unreachable or the committed migration journal is not fully
applied. Provider or scorer misconfiguration does not stop the HTTP API; it leaves the mining
runtime explicitly `degraded` and issues no jobs until the missing inputs and scorer readiness exist.

## Configuration

Copy `.env.example` to `.env` and fill only what is needed. `src/config.ts` is the authority; keys
not present in its schema are ignored even when present in `.env.example`.

Required in every environment: `DATABASE_URL`, `BETTER_AUTH_SECRET` (at least 32 characters) and
`BETTER_AUTH_URL`. `WEB_ORIGIN` defaults to `http://localhost:3000`.

Production additionally requires:

- `BETTER_AUTH_URL` and `WEB_ORIGIN` on the same HTTPS origin, because browser auth goes through the
  web `/api/*` proxy;
- `REDIS_URL` for shared auth rate limiting;
- `PUBLIC_API_BASE_URL`, a bare HTTPS origin used in immutable task URLs and never the provider host;
- a coherent `TURNSTILE_SECRET_KEY`/`TURNSTILE_SITE_KEY` pair unless `TURNSTILE_OPT_OUT=true`.

Mining activation requires all four of `PROVIDER_BASE_URL`, `PROVIDER_API_TOKEN`, `SCORER_URL` and
`PUBLIC_API_BASE_URL`. Missing any of them keeps the API up in a degraded state. Optional tuning:
`PORT=4000`, `DATABASE_POOL_MAX=10`, `SCORER_TIMEOUT_MS=20000`, `SCORER_READY_TIMEOUT_MS=2000`,
`SCORER_READY_CACHE_MS=5000`, `SHARE_QUEUE_CONCURRENCY=8`, `MINING_UNCOMMITTED_TIMEOUT_MS=3600000`, `ADMIN_USER_IDS`,
`TRUSTED_PROXY_CIDRS`, and `METRICS_TOKEN` (the bearer token required by `GET /metrics`; when it is
empty, the route returns `404`). `COOKIE_DOMAIN` is preferred empty (host-only); production also
accepts exactly `.pool.glyphq.org`.

`PROVIDER_BASE_URL` is the only way to reach Qubic and is a placeholder (`https://provider.example`)
in the example file. This repository contains no node URL, no node client and no node credentials.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Request/WS flow, trust boundaries, ledger flow, Docker topology, failure modes |
| [docs/PROVIDER.md](docs/PROVIDER.md) | Full provider capability matrix, auth, ETag, SSE, polling, idempotency, reconciliation |
| [docs/AUTH.md](docs/AUTH.md) | better-auth config, immutable usernames, synthetic email, cookies, Redis rate limits, Turnstile, admin IDs |
| [docs/DATA_MODEL.md](docs/DATA_MODEL.md) | Tables, keys, indexes and idempotency constraints |
| [docs/API.md](docs/API.md) | Public, auth, me, rig, ledger, admin, WS, health and error contracts |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | GPP/1 mapping to pool modules |
| [docs/JOBS.md](docs/JOBS.md) | Provider job projection, identity leases, submission states |
| [docs/PAYOUTS.md](docs/PAYOUTS.md) | PPLNS, epoch close, double-entry invariants, external settlement, signer isolation, payouts |
| [docs/SCORING.md](docs/SCORING.md) | Pool-side scorer HTTP client and share-scoring contract |
| [docs/GLYPH.md](docs/GLYPH.md) | Read-only Glyph API client, caching and failure policy |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Deployment, migrations, health, backups, outage runbooks |

The canonical wire protocol is in the [`protocol`](https://github.com/glyph-pool/protocol) repository. It is a spec plus JSON
Schema and fixtures; there is **no npm package** and this repo has no dependency on
a shared protocol package.

## Non-negotiables

- No direct Qubic node access anywhere. Mining lifecycle is provided exclusively by the configured
  provider.
- The provider verdict is authoritative for credit. The pool re-scores every accepted share locally
  but never overrides the provider.
- Financial rows are append-only double-entry. No manual balance edits, no off-ledger IOUs, no hot
  keys in this process.
- The provider vendor name is never written in this repository; code and docs call it "the
  provider".
- Commit messages are `action(scope): natural language`, lower-case, no body/footer, enforced by
  commitlint and lefthook.

## License

Apache-2.0. See [LICENSE](LICENSE).
