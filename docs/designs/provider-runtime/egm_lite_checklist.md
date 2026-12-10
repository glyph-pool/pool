# EGM Lite — provider client audit (pool)

Scope: `pool` only. Owned files: `src/provider/**`, `test/provider/**`.
Spec sources audited: `pool/docs/PROVIDER.md` (§3 transport, §4 capability matrix, §6 SSE, §7 ETag,
§8 idempotency, §13 tests), `.github/docs/designs/slice-4-mining.md`,
`.github/docs/designs/slice-6-jobs.md`, `.github/ARCHITECTURE.md` §6, `pool/docs/JOBS.md`.

## Checklist

- [x] Tier: EGM Lite. Hardening of an existing, documented module; no wire/protocol change and
  well under 100 non-test lines.
- [x] Capability matrix compared method by method with `PROVIDER.md` §4: all 25 read/write methods
  exist with the documented resource paths, conditional reads, and operator guards. No missing
  endpoint; no invented endpoint.
- [x] Transport policy verified in code and by probe: bearer auth, 10 s timeout through body read,
  full-jitter backoff, `Retry-After` (delay-seconds and HTTP-date), retryable 408/425/429/5xx,
  non-retryable 4xx/protocol, JSON body cap, 64 KiB error body cap, redirect rejection,
  `X-Request-Id`, `X-Ant-Tick`, 304 + ETag union.
- [x] Gaps found and fixed:
  1. SSE: a standalone `retry:` block (no `data`) was dropped by the parser, so the provider's
     reconnection hint never reached the reconnect loop. `PROVIDER.md` §6 requires the `retry:`
     field to update the base delay. Parser now emits a control event for a retry-only block;
     the loop applies it without dispatching a handler or corrupting the cursor.
  2. Submission idempotency: `SubmissionOptions.dedupId` let a caller send the GPP/1 `shareId` as
     the `Idempotency-Key`. `PROVIDER.md` §8 (and `ARCHITECTURE.md`, `DATA_MODEL.md`) state the key
     is derived from the immutable submit payload and is not the client share id. Removed the
     option; the key is `idempotencyKey` when supplied, else `submissionIdempotencyKey(payload)`.
  3. Caller-supplied `idempotencyKey` values are validated as non-empty single-line header values
     so a local bug surfaces as `ProviderValidation` instead of a retried `Headers.set` TypeError.
  4. Opaque dedup ids: `solutionLookupInputSchema` required `ant-[0-9a-f]{16}` while the verdict
     and receipt schemas accepted any string, so a provider-issued reference that did not match the
     guessed pattern made receipt lookup fail closed. Dedup ids are now bounded opaque strings
     (`1..128`) everywhere, and `getSolution("")` is rejected locally instead of requesting
     `/v1/ant/solutions/`.
- [x] Out of scope (other owners): `src/jobs` runtime wiring (SSE-driven refresh, ETag snapshot
  cache), `src/config.ts` provider tuning, observability instrumentation.
- [x] Focused tests added for every fix plus `Retry-After` HTTP-date, 425 retry, `X-Request-Id`,
  and 404 cursor resync. Provider suite is self-contained; no live provider access.

## Verification

`npx vitest run test/provider`, `npx tsc --noEmit` (provider files clean; pre-existing
`src/mining/admin.ts` errors belong to another worker), `bunx biome check src/provider
test/provider`.
