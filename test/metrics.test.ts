import { afterAll, beforeEach, describe, expect, it } from "vitest";

// `src/config.ts` parses the environment at module load, so this test must set
// the token before importing the app. Static imports are hoisted and cannot
// express that ordering; this is the module-loading boundary the rule exempts.
process.env.METRICS_TOKEN = "test-metrics-token";

const { app } = await import("../src/app.ts");
const { closeDatabase } = await import("../src/db/client.ts");
const { readMiningMetrics } = await import("../src/mining/admin.ts");
const { isMetricsAuthorized, metrics } = await import("../src/observability/metrics.ts");
const { resetMiningRuntimeStatus, setMiningObservabilitySource, updateMiningRuntimeStatus } =
  await import("../src/runtime/status.ts");

const BASE_URL = "http://localhost:4000";
const AUTHORIZATION = { Authorization: "Bearer test-metrics-token" };

function parseSamples(text: string): Map<string, number> {
  const samples = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (line.length === 0 || line.startsWith("#")) continue;
    const separator = line.lastIndexOf(" ");
    samples.set(line.slice(0, separator), Number(line.slice(separator + 1)));
  }
  return samples;
}

async function scrape(headers: Record<string, string> = AUTHORIZATION): Promise<Response> {
  return await app.request(`${BASE_URL}/metrics`, { headers });
}

beforeEach(() => {
  metrics.reset();
  resetMiningRuntimeStatus();
});

afterAll(async () => {
  delete process.env.METRICS_TOKEN;
  await closeDatabase();
});

describe("metrics bearer authorization", () => {
  it("accepts only the configured bearer token", () => {
    expect(isMetricsAuthorized(undefined, "token")).toBe(false);
    expect(isMetricsAuthorized("", "token")).toBe(false);
    expect(isMetricsAuthorized("Bearer token", undefined)).toBe(false);
    expect(isMetricsAuthorized("Bearer token", "")).toBe(false);
    expect(isMetricsAuthorized("Basic token", "token")).toBe(false);
    expect(isMetricsAuthorized("Bearer wrong", "token")).toBe(false);
    expect(isMetricsAuthorized("Bearer token", "token")).toBe(true);
    expect(isMetricsAuthorized("bearer token", "token")).toBe(true);
    expect(isMetricsAuthorized("Bearer   token  ", "token")).toBe(true);
  });

  it("hides the endpoint from unauthenticated and misauthenticated scrapes", async () => {
    for (const headers of [
      {},
      { Authorization: "Bearer wrong-token" },
      { Authorization: "Basic test-metrics-token" },
    ]) {
      const response = await scrape(headers);
      expect(response.status).toBe(404);
      expect(response.headers.get("Content-Type")).toBe("application/problem+json");
      const body = (await response.json()) as { code: string; detail: string };
      expect(body.code).toBe("not_found");
      expect(body.detail).not.toContain("metrics");
    }
  });
});

describe("metrics exposition", () => {
  it("returns Prometheus text with process, HTTP, readiness, runtime and mining metrics", async () => {
    expect((await app.request(`${BASE_URL}/healthz`)).status).toBe(200);
    updateMiningRuntimeStatus({
      mode: "active",
      reasons: [],
      provider: { configured: true, running: true },
      scorer: { configured: true, ready: true },
      gateway: { mounted: true },
    });

    const response = await scrape();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const text = await response.text();
    const samples = parseSamples(text);
    const mining = await readMiningMetrics();

    expect(text).toContain("# TYPE glyph_pool_http_requests_total counter");
    expect(text).toContain("# TYPE glyph_pool_http_request_duration_seconds histogram");
    expect(samples.get("glyph_pool_up")).toBe(1);
    expect(
      samples.get('glyph_pool_http_requests_total{method="GET",route="/healthz",status="200"}'),
    ).toBe(1);
    expect(
      samples.get('glyph_pool_http_request_duration_seconds_count{method="GET",route="/healthz"}'),
    ).toBe(1);
    expect(
      samples.get(
        'glyph_pool_http_request_duration_seconds_bucket{le="+Inf",method="GET",route="/healthz"}',
      ),
    ).toBe(1);
    expect(samples.get('glyph_pool_readiness_check_ok{check="database"}')).toBe(1);
    expect(samples.get("glyph_pool_ready")).not.toBeUndefined();
    expect(
      samples.get(
        'glyph_pool_mining_runtime_info{gateway="mounted",mode="active",provider="running",scorer="ready"}',
      ),
    ).toBe(1);
    expect(samples.get("glyph_pool_mining_runtime_degraded")).toBe(0);
    expect(samples.get("glyph_pool_mining_provider_running")).toBe(1);
    expect(samples.get("glyph_pool_mining_scorer_ready")).toBe(1);
    expect(samples.get("glyph_pool_mining_scorer_ready_observed")).toBe(1);
    expect(samples.get("glyph_pool_mining_metrics_available")).toBe(1);
    expect(samples.get("glyph_pool_mining_epoch")).toBe(mining.epoch);
    expect(samples.get(`glyph_pool_mining_jobs{epoch="${mining.epoch}"}`)).toBe(mining.jobs);
    expect(samples.get(`glyph_pool_mining_shares{epoch="${mining.epoch}",status="all"}`)).toBe(
      mining.shares,
    );
    expect(samples.get(`glyph_pool_mining_qualified_identities{epoch="${mining.epoch}"}`)).toBe(
      mining.qualifiedIdentities,
    );
    expect(text).not.toContain("test-metrics-token");
  });

  it("renders provider feed, assignment age, WS and accounting families from real sources", async () => {
    const fetchedAt = Date.now() - 5_000;
    updateMiningRuntimeStatus({
      mode: "active",
      reasons: [],
      provider: {
        configured: true,
        running: true,
        feed: {
          state: "live",
          events: 3,
          reconnects: 1,
          resyncs: 0,
          lastEventAt: Date.now() - 1_000,
          lastErrorCode: null,
        },
      },
    });
    setMiningObservabilitySource(() => ({
      providerStateFetchedAt: fetchedAt,
      gateway: { sessions: 2, sharesReceived: 9, pendingShares: 1, backpressureEvents: 4 },
    }));

    const samples = parseSamples(await (await scrape()).text());
    expect(samples.get('glyph_pool_mining_provider_sse_info{state="live"}')).toBe(1);
    expect(samples.get("glyph_pool_mining_provider_sse_connected")).toBe(1);
    expect(
      samples.get("glyph_pool_mining_provider_sse_last_event_timestamp_seconds"),
    ).toBeGreaterThan(0);
    expect(samples.get("glyph_pool_provider_assignment_age_seconds")).toBeGreaterThanOrEqual(5);
    expect(samples.get("glyph_pool_ws_sessions")).toBe(2);
    expect(samples.get("glyph_pool_ws_pending_shares")).toBe(1);
    expect(samples.get("glyph_pool_ws_shares_received")).toBe(9);
    expect(samples.get("glyph_pool_ws_backpressure_events")).toBe(4);
    expect(samples.get("glyph_pool_ledger_imbalance")).toBe(0);
    expect(samples.get("glyph_pool_ledger_duplicate_idempotency_keys")).toBe(0);
    expect(samples.get("glyph_pool_payout_pending_requests")).not.toBeUndefined();
  });

  it("never labels samples with the raw request path", async () => {
    await app.request(`${BASE_URL}/does-not-exist`);

    const text = await (await scrape()).text();
    const samples = parseSamples(text);
    expect(
      samples.get('glyph_pool_http_requests_total{method="GET",route="unmatched",status="404"}'),
    ).toBe(1);
    expect(text).not.toContain("does-not-exist");
  });

  it("emits only valid Prometheus exposition lines", async () => {
    const text = await (await scrape()).text();
    const samplePattern =
      /^[a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\]|\\.)*"(?:,[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\]|\\.)*")*\})? [+-]?(?:\d+(?:\.\d+)?|Inf|NaN)$/;

    const lines = text.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      if (line.startsWith("# HELP ") || line.startsWith("# TYPE ")) continue;
      expect(line).toMatch(samplePattern);
    }
  });
});
