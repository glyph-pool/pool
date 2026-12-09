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

## Status: local auth slice

The local vertical slice implements configuration validation, the Drizzle schema and migration,
better-auth username/password sessions (same-origin cookie for the browser), and the Hono app in
`src/app.ts` with the Bun entry `src/server.ts`. Live routes are `/healthz`, `/readyz`,
`/v1/public/status`, `/api/auth/*`, `/v1/me` and the rig routes.

Not implemented yet: GPP/1 WebSocket, mining sessions, share intake, scoring, the ledger and
payouts. Those module directories remain placeholders.

What is fixed by this repository:

- module boundaries and dependency direction;
- the provider capability matrix and the rule that the provider is the only path to Qubic;
- GPP/1 endpoint and message mapping;
- data model, ledger and payout invariants;
- HTTP/WS surface, errors, limits and auth flows;
- operations, health, metrics and failure runbooks.

## Layout

```text
pool/
├── src/
│   ├── auth/           better-auth instance, admin bootstrap, Redis rate limits
│   ├── db/             Drizzle client and schema
│   ├── app.ts          Hono app, route groups, middleware
│   ├── server.ts       Bun serve entrypoint
│   ├── config.ts       Zod environment validation
│   ├── api/            route groups and WS upgrade (later slices)
│   ├── glyph/          read-only Glyph API client
│   ├── ledger/         double-entry postings, balances, Merkle roots
│   ├── mining/         epoch/job state, sessions, share intake
│   ├── observability/  pino, OpenTelemetry, metrics, health
│   ├── payouts/        PPLNS, batches, reconciliation, receipts
│   ├── protocol/       GPP/1 codec, schemas, vendored fixtures
│   ├── provider/       provider HTTP/SSE client, retries, ETag, dedup
│   ├── scoring/        scorer HTTP client
│   └── jobs/           leader-elected background loops
├── docs/               architecture and contracts
├── drizzle/            generated SQL migrations and journal
├── Dockerfile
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
bun run test         # vitest run against local Postgres
bun run db:generate  # drizzle-kit generate
bun run db:migrate   # drizzle-kit migrate
bunx lefthook install
```

No npm, no Node. The lockfile is `bun.lock` and is committed.

## Configuration

Copy `.env.example` to `.env` and fill only what is needed. The auth slice requires
`DATABASE_URL`, `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`. `BETTER_AUTH_URL` and `WEB_ORIGIN`
must be the same web origin in production because browser auth goes through the web `/api/*`
proxy. `REDIS_URL` is required in production for shared rate limiting. `COOKIE_DOMAIN` is
preferred empty (host-only); production accepts only `.pool.glyphq.org` when deliberately sharing
with the API host. `ADMIN_USER_IDS` grants admin by immutable user ID; usernames never bootstrap
admin. Turnstile requires both `TURNSTILE_SECRET_KEY` and `TURNSTILE_SITE_KEY` in production unless
`TURNSTILE_OPT_OUT=true`. Provider, scorer and R2 variables remain for later slices.

`PROVIDER_BASE_URL` is the only way to reach Qubic, and it is a placeholder
(`https://provider.example`) in the example file. This repository contains no node URL, no node
client and no node credentials. `GLYPH_API_URL` is read-only network context and never used for
submission.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Request/WS flow, trust boundaries, ledger flow, Docker topology, failure modes |
| [docs/PROVIDER.md](docs/PROVIDER.md) | Full provider capability matrix, auth, ETag, SSE, polling, idempotency, reconciliation |
| [docs/AUTH.md](docs/AUTH.md) | better-auth config, immutable usernames, synthetic email, cookies, Redis rate limits, Turnstile, admin IDs |
| [docs/DATA_MODEL.md](docs/DATA_MODEL.md) | Tables, keys, indexes and idempotency constraints |
| [docs/API.md](docs/API.md) | Public, auth, me, admin, WS, health and error contracts |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | GPP/1 mapping to pool modules |
| [docs/PAYOUTS.md](docs/PAYOUTS.md) | PPLNS, epoch close, double-entry invariants, signer isolation, receipts |
| [docs/GLYPH.md](docs/GLYPH.md) | Read-only Glyph API usage and caching |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Deployment, migrations, metrics, backups, outage runbooks |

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
