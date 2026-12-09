# Glyph API usage

Status: scaffold. `src/glyph` will contain a read-only client. The pool uses Glyph API for public
network context and display data only.

## 1. Boundary

- Base URL: `GLYPH_API_URL`, default `https://api.glyphq.org`.
- Read-only. The client exposes only `GET` operations and has no generic request passthrough.
- No credentials are sent. If Glyph API later requires a key, it is a read-only key scoped to these
  endpoints, never a provider credential.
- Glyph API is **never** used for share submission, verdicts, balances, payouts, identity claims or
  any mining lifecycle decision. Those come from the provider only.
- Network egress is restricted to the Glyph API host from the worker/api containers; redirects to
  other hosts are refused.

## 2. Used endpoints

| Endpoint | Use | Cache |
| --- | --- | --- |
| `GET /healthz` | Upstream availability indicator | 10 s |
| `GET /v1/status` | Network status, current tick/epoch context for dashboards | 5 s |
| `GET /v1/ticks` | Recent ticks for public charts and sanity display | 2 s for the latest page, 30 s for older pages |
| `GET /v1/identities/{identity}` | Label/identity display for a miner's own page | 5 min |

Only these paths are allowlisted in the client. Query parameters are validated against a fixed
schema; no arbitrary URL is accepted from a request body or query.

## 3. Caching

- Redis keys: `glyph:<path>:<canonical-query>` with a JSON envelope `{ body, fetchedAt, etag }`.
- TTLs are the table above. Stale-while-revalidate: serve stale for up to 5× TTL while one process
  refreshes; beyond that, serve the last value with `stale: true` and an `asOf` timestamp.
- Single-flight per key: concurrent misses wait on one upstream request, never a thundering herd.
- If the upstream supports `ETag`, send `If-None-Match` and extend the cache on 304. Never parse
  ETags.
- Negative caching: 404 for an identity is cached 60 s; 5xx is not cached.
- Public HTTP responses built from Glyph data include `Cache-Control: public, max-age=5,
  stale-while-revalidate=30` only for aggregate stats; identity pages are private and `no-store`.

## 4. Transport policy

| Concern | Policy |
| --- | --- |
| Timeout | 2 s connect, 5 s total |
| Retries | 2 attempts, 200 ms then 800 ms with jitter |
| Circuit breaker | 5 failures in 30 s opens for 30 s |
| Rate | ≤ 5 requests/second globally, burst 20; shared Redis token bucket |
| Response size | 2 MiB cap |
| Validation | Zod schema at the boundary; unknown fields ignored; malformed body is an error |
| User-Agent | `glyph-pool/<version>` |
| Tracing | `glyph.request` span with path template only |

## 5. Failure behaviour

Glyph API is informational. Its failure never blocks:

- authentication or sessions;
- WebSocket mining sessions and share intake;
- scoring, provider submission or verdicts;
- ledger postings, epoch close or payouts.

When Glyph is unavailable:

- dashboards show cached data with `asOf` and `stale: true`;
- public stats keep serving if their own cache is warm, otherwise omit Glyph-derived fields rather
  than inventing them;
- the readiness probe reports `glyph: "degraded"` but stays 200;
- an alert fires after 10 minutes of failure; on-call follows the provider/Glyph runbook.

## 6. Data use and privacy

- Glyph identity data is public network data but is not joined into public pool leaderboards unless
  the miner opts in.
- The pool never sends miner usernames, IPs, sessions or payout destinations to Glyph API.
- Responses are displayed as-is with a source and timestamp; no derived claims such as "current
  reward" are computed from them.
- No write, POST, PUT, PATCH or DELETE method exists in the client. A code review rule and an
  allowlist test enforce this.

## 7. Why not use Glyph for mining

| Need | Source |
| --- | --- |
| Assignment, epoch phase, ant context | Provider |
| ANN roots/parents, task data | Provider |
| Solution submit/lookup/verdict | Provider |
| Identity claim/mine/release | Provider |
| Pool balance, attestations, metrics | Provider |
| Network tick/status display | Glyph API |
| Public identity labels | Glyph API |

Mixing these sources would create a second, non-authoritative path to credit and is prohibited.
