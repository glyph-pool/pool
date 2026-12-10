# Glyph API usage

Status: **implemented** as a read-only client in `src/glyph`. The pool reads public network
status for `GET /v1/public/stats`; it never writes to Glyph and never uses Glyph for mining.

## 1. Boundary

- Base URL: `GLYPH_API_URL` (`https://api.glyphq.org` in examples). When empty, the client is not
  constructed and public stats omit network fields; no request is attempted.
- Read-only. The client exposes `getHealth`, `getStatus`, `getTicks` and `getIdentity`, all `GET`.
  There is no generic request passthrough and no write verb.
- No credentials are sent. If Glyph later requires a key, it is a read-only key scoped to these
  endpoints, never a provider credential.
- Glyph is **never** used for share submission, verdicts, balances, payouts, identity claims or any
  mining lifecycle decision. Those come from the provider only.
- The base URL must be a bare origin: a path, query, fragment or embedded credentials are rejected.
  Requests use `redirect: "manual"`; a redirect response is a protocol error, so the client cannot
  be bounced to another host.

## 2. Endpoints

| Method | Client call | Path | Cache |
| --- | --- | --- | --- |
| `getHealth` | upstream availability | `GET /healthz` | 10 s |
| `getStatus` | network tick/epoch context | `GET /v1/status` | 5 s |
| `getTicks` | recent ticks for public charts | `GET /v1/ticks` | 2 s |
| `getIdentity` | label for a miner's own page | `GET /v1/identities/{identity}` | 5 min |

Only these paths are allowlisted. Identity input must match `[A-Za-z0-9._:-]{1,128}` and is
path-encoded; anything else is rejected before a request is made.

## 3. Caching

- In-process TTL cache keyed by path, with the TTLs above. The runtime is single-instance, so a
  Redis cache is not part of this slice.
- Stale-while-revalidate: within 5× TTL, a stale value is served while one refresh runs
  (single-flight per key); after that a blocking refresh runs, and a retryable failure serves the
  last value with `stale: true` and the original `fetchedAt` as `asOf`.
- `ETag` is sent back as `If-None-Match`; a `304` extends the cached entry without re-reading a
  body.
- Negative caching: an identity `404` is cached for 60 s. `5xx` and transport failures are not
  cached.
- `GET /v1/public/stats` sends `Cache-Control: public, max-age=5, stale-while-revalidate=30` and
  includes `network` only when data is available. Failure omits the field rather than inventing
  values.

## 4. Transport policy

| Concern | Policy |
| --- | --- |
| Timeout | 5 s per attempt (2 s for the stats read) via `AbortController` |
| Retries | 2 attempts total for transport/timeout/5xx/429; full-jitter backoff capped at 800 ms |
| Retry-After | Honoured for `429` |
| Circuit breaker | 5 failed requests in 30 s opens for 30 s |
| Response size | 2 MiB cap; oversized bodies are a protocol error |
| Validation | Zod schema at the boundary; typed known fields, `.passthrough()` retains extras |
| User-Agent | `glyph-pool/<version>` |
| Redirects | Refused (`redirect: "manual"`) |

## 5. Typed failures

All failures extend `GlyphError` with a `code`: `glyph_configuration`, `glyph_transport`,
`glyph_timeout`, `glyph_unavailable`, `glyph_rate_limited`, `glyph_request`, `glyph_not_found`,
`glyph_protocol`, `glyph_circuit_open`. Transport, timeout, 5xx, 429 and circuit-open are
retryable; a `404`, other `4xx` and schema/JSON failures are terminal.

Glyph is informational. Its failure never blocks:

- authentication or sessions;
- WebSocket mining sessions and share intake;
- scoring, provider submission or verdicts;
- ledger postings, epoch close or payouts.

Public stats keep serving persisted pool data and omit `network` when Glyph is unavailable.

## 6. Data use and privacy

- Glyph identity data is public network data but is not joined into public pool leaderboards unless
  the miner opts in.
- The pool never sends miner usernames, IPs, sessions or payout destinations to Glyph.
- Responses are displayed as-is with a source (`asOf`) and `stale` flag; no derived claims such as
  "current reward" are computed from them.
- No write, POST, PUT, PATCH or DELETE method exists in the client, enforced by tests.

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
