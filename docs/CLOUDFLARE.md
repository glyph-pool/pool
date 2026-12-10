# Cloudflare runtime

Status: target architecture. The production target is the Bun/Hono service on the origin VPS
behind Cloudflare Tunnel; the web Worker proxies browser `/api/*` calls to it. Nothing described
here is deployed yet. The Worker + Durable Objects layout below is the migration target. Local development and Docker Compose run the same Hono app on Bun. The
C++ scorer, payout signer, and any long-running provider ingest worker stay on
the origin VPS; they do not run in a Worker.

## Target topology

```text
miner TUI ──wss──> Cloudflare Worker (pool-api)
                         │
                         ├─ Hono HTTP: /api/auth/*, /v1/public/*, /v1/me/*, /v1/admin/*
                         ├─ Durable Object: MiningSession (per authenticated miner)
                         ├─ Durable Object: ProviderFeed (per tenant; SSE/poll fan-in)
                         ├─ Hyperdrive ──> PostgreSQL
                         ├─ R2 ─────────> task artifacts, releases
                         └─ HTTPS ──────> scorer origin (Cloudflare Tunnel, private)
```

The web Worker is a separate deployment (`web`). The provider is reached only by
the pool Worker/DO over its partner API. No component connects to a Qubic node.

## Bindings

| Binding | Type | Purpose |
| --- | --- | --- |
| `HYPERDRIVE` | Hyperdrive | PostgreSQL connection pool for better-auth, Drizzle, ledger |
| `MINING_SESSION` | Durable Object | One WebSocket session per miner; credit/backpressure; resume state |
| `PROVIDER_FEED` | Durable Object | One provider SSE/assignment feed per tenant; fan-out to sessions |
| `ARTIFACTS` | R2 bucket | Content-addressed task artifacts and release assets |
| `PAYOUT_QUEUE` | Queue | Ledger→signer payout intents; consumed by the origin signer |
| `PROVIDER_QUEUE` | Queue | Deferred provider retries when request-path retries are exhausted |
| `ENVIRONMENT` | var | `development`, `staging`, or `production` |

`wrangler.jsonc.example` demonstrates the shape. Copy it to `wrangler.jsonc` in
the deployment environment, replace the Hyperdrive ID and bucket names, and add
real routes at deploy time. Never commit a generated `wrangler.jsonc` containing
account IDs or secrets.

## Durable Objects

- **`MiningSession`** owns one authenticated miner connection. It receives
  GPP/1 frames, enforces credit/backpressure, persists the resume token and
  unacknowledged verdicts in DO storage, and uses an alarm for idle expiry. It
  never holds the provider token or the payout key.
- **`ProviderFeed`** owns one provider SSE connection and the 30 s assignment
  poll per tenant. It deduplicates by provider event ID, stores the last event
  ID and snapshot, and broadcasts phase/assignment changes to live sessions.
  A missing/overlapping event ID or a 400/410 forces a full context resync; the
  scope is defined in `docs/ARCHITECTURE.md`.
- DO classes are declared in `wrangler.jsonc` and exported from the Worker entry.
  There is no Worker-side global mutable state for a miner or tenant.

## PostgreSQL and Hyperdrive

- Better-auth tables, users, miners, jobs, shares, ledger entries, payouts, and
  audit events live in PostgreSQL.
- Workers reach it through Hyperdrive. Use a pooled connection string and keep
  transactions short; never hold a transaction across a provider fetch.
- Local Docker uses the same schema against the Compose PostgreSQL service, so
  integration tests exercise the same SQL.
- Redis is a local/development convenience for rate limits and cache. Production
  uses Durable Object storage and the Cache API instead; do not add a Redis
  dependency to the Worker request path.

## Scorer origin

The native scorer cannot run in a Worker. Run it on the origin VPS behind a
Cloudflare Tunnel with a private hostname, and set `SCORER_URL` in the Worker
environment. The Worker calls only `POST /v1/score` and `GET /healthz`; it never
exposes the scorer publicly. If the scorer is unavailable, shares fail closed:
the session receives a retryable error and no credit is written.

## Secrets

Set with `wrangler secret put` or the deployment environment, never in
`wrangler.jsonc`:

- `BETTER_AUTH_SECRET`
- `PROVIDER_API_TOKEN`
- `TURNSTILE_SECRET_KEY`
- a scorer endpoint (`SCORER_URL`) is not required to be secret; the internal scorer is not
  authenticated with a shared secret today
- `PAYOUT_SIGNER_TOKEN` is **not** a Worker secret; the signer is a separate
  origin process with its own key and is not reachable from the Worker.

## Deploy policy

- Work and verify on `dev` and locally. Deploy only from `main`.
- Web and pool Workers deploy from GitHub Actions on `main` after CI passes.
- The origin scorer/signer deploy from `main` to the VPS over SSH. The host and
  key path are deployment secrets, never repository files.
- The provider token is a partner secret. Rotate it by updating the Worker
  secret and restarting the `ProviderFeed`; never log it.

## Local parity

```sh
bun run dev              # Bun/Hono on :4000, local Postgres/Redis
bunx wrangler dev       # Workers runtime against staging bindings, once the entry exists
```

The Docker Compose stack in `infra` remains the local integration environment.
It is not the production topology.
