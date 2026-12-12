import { createHash, timingSafeEqual } from "node:crypto";
import type { MiningMetricsSnapshot } from "../mining/admin.ts";
import type { ReadinessReport } from "../readiness.ts";
import type { AccountingMetricsSnapshot } from "../runtime/accounting.ts";
import {
  type MiningRuntimeStatus,
  publicMiningStatus,
  readMiningObservability,
} from "../runtime/status.ts";

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** Default Prometheus buckets for request latency, in seconds. */
export const HTTP_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

export type MetricLabels = Record<string, string>;

interface CounterSeries {
  labels: MetricLabels;
  value: number;
}

interface CounterFamily {
  help: string;
  series: Map<string, CounterSeries>;
}

interface HistogramSeries {
  labels: MetricLabels;
  counts: number[];
  sum: number;
  count: number;
}

interface HistogramFamily {
  help: string;
  bounds: readonly number[];
  series: Map<string, HistogramSeries>;
}

interface GaugeSample {
  name: string;
  help: string;
  labels: MetricLabels;
  value: number;
}

function labelKey(labels: MetricLabels): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}\u0000${labels[key] ?? ""}`)
    .join("\u0001");
}

function escapeLabelValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function formatLabels(labels: MetricLabels): string {
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}="${escapeLabelValue(labels[key] ?? "")}"`);
  return parts.length === 0 ? "" : `{${parts.join(",")}}`;
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "+Inf";
  if (value === Number.NEGATIVE_INFINITY) return "-Inf";
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

function sortedByKey<T>(map: Map<string, T>): T[] {
  return [...map.keys()].sort().map((key) => map.get(key) as T);
}

/**
 * In-memory counters and histograms for a single process. Prometheus scrapes
 * counters, so restarting the process resets them; that is expected. Dynamic
 * point-in-time state is rendered as gauges by `renderMetrics` instead of being
 * stored here, which keeps label changes from leaving stale series behind.
 */
export class MetricsRegistry {
  readonly counters = new Map<string, CounterFamily>();
  readonly histograms = new Map<string, HistogramFamily>();

  incrementCounter(name: string, help: string, labels: MetricLabels = {}, value = 1): void {
    if (!Number.isFinite(value) || value < 0) return;
    const family = this.counters.get(name) ?? { help, series: new Map() };
    this.counters.set(name, family);
    const key = labelKey(labels);
    const series = family.series.get(key) ?? { labels: { ...labels }, value: 0 };
    series.value += value;
    family.series.set(key, series);
  }

  observeHistogram(
    name: string,
    help: string,
    value: number,
    labels: MetricLabels = {},
    bounds: readonly number[] = HTTP_DURATION_BUCKETS,
  ): void {
    if (!Number.isFinite(value) || value < 0) return;
    const family = this.histograms.get(name) ?? { help, bounds, series: new Map() };
    this.histograms.set(name, family);
    const key = labelKey(labels);
    const series =
      family.series.get(key) ??
      ({
        labels: { ...labels },
        counts: bounds.map(() => 0),
        sum: 0,
        count: 0,
      } satisfies HistogramSeries);
    series.sum += value;
    series.count += 1;
    for (let index = 0; index < bounds.length; index += 1) {
      const bound = bounds[index];
      if (bound !== undefined && value <= bound) {
        series.counts[index] = (series.counts[index] ?? 0) + 1;
      }
    }
    family.series.set(key, series);
  }

  render(): string {
    const lines: string[] = [];

    for (const name of [...this.counters.keys()].sort()) {
      const family = this.counters.get(name);
      if (!family) continue;
      lines.push(`# HELP ${name} ${family.help}`, `# TYPE ${name} counter`);
      for (const series of sortedByKey(family.series)) {
        lines.push(`${name}${formatLabels(series.labels)} ${formatNumber(series.value)}`);
      }
    }

    for (const name of [...this.histograms.keys()].sort()) {
      const family = this.histograms.get(name);
      if (!family) continue;
      lines.push(`# HELP ${name} ${family.help}`, `# TYPE ${name} histogram`);
      for (const series of sortedByKey(family.series)) {
        let cumulative = 0;
        for (let index = 0; index < family.bounds.length; index += 1) {
          cumulative += series.counts[index] ?? 0;
          lines.push(
            `${name}_bucket${formatLabels({ ...series.labels, le: String(family.bounds[index]) })} ${cumulative}`,
          );
        }
        lines.push(
          `${name}_bucket${formatLabels({ ...series.labels, le: "+Inf" })} ${series.count}`,
        );
        lines.push(`${name}_sum${formatLabels(series.labels)} ${formatNumber(series.sum)}`);
        lines.push(`${name}_count${formatLabels(series.labels)} ${series.count}`);
      }
    }

    return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  }

  reset(): void {
    this.counters.clear();
    this.histograms.clear();
  }
}

/** Process-wide registry used by the HTTP middleware and the `/metrics` route. */
export const metrics = new MetricsRegistry();

/**
 * Bearer check for `/metrics`. Missing configuration, a missing header and a
 * mismatched token all fail the same way; hashing both sides first keeps the
 * comparison constant-time even for different lengths.
 */
export function isMetricsAuthorized(
  authorization: string | null | undefined,
  expectedToken: string | null | undefined,
): boolean {
  if (!expectedToken) return false;
  if (!authorization) return false;
  const match = /^Bearer[ \t]+(.+)$/i.exec(authorization.trim());
  if (!match) return false;
  const provided = createHash("sha256")
    .update(match[1] ?? "", "utf8")
    .digest();
  const expected = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(provided, expected);
}

export function recordHttpRequest(
  method: string,
  route: string,
  status: number,
  durationSeconds: number,
): void {
  metrics.incrementCounter(
    "glyph_pool_http_requests_total",
    "HTTP requests by method, matched route template and status code.",
    { method, route, status: String(status) },
  );
  metrics.observeHistogram(
    "glyph_pool_http_request_duration_seconds",
    "HTTP request duration in seconds by method and matched route template.",
    durationSeconds,
    { method, route },
  );
}

export interface MetricsSnapshot {
  runtime: MiningRuntimeStatus;
  readiness: ReadinessReport | null;
  mining: MiningMetricsSnapshot | null;
  accounting: AccountingMetricsSnapshot | null;
  now: number;
  uptimeSeconds: number;
  memory: { rss: number; heapUsed: number; heapTotal: number };
  version: string;
  environment: string;
}

function renderGauges(samples: readonly GaugeSample[]): string {
  const families = new Map<string, { help: string; series: CounterSeries[] }>();
  for (const sample of samples) {
    const family = families.get(sample.name) ?? { help: sample.help, series: [] };
    family.series.push({ labels: sample.labels, value: sample.value });
    families.set(sample.name, family);
  }

  const lines: string[] = [];
  for (const name of [...families.keys()].sort()) {
    const family = families.get(name);
    if (!family) continue;
    lines.push(`# HELP ${name} ${family.help}`, `# TYPE ${name} gauge`);
    const series = [...family.series].sort((left, right) =>
      labelKey(left.labels).localeCompare(labelKey(right.labels)),
    );
    for (const entry of series) {
      lines.push(`${name}${formatLabels(entry.labels)} ${formatNumber(entry.value)}`);
    }
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function readinessCheckOk(
  status: ReadinessReport["checks"][keyof ReadinessReport["checks"]],
): number {
  return status === "ok" || status === "not_configured" ? 1 : 0;
}

/**
 * Prometheus exposition for the process, runtime registry, readiness and the
 * current epoch's mining state. Every gauge is rebuilt from the live snapshot,
 * so a label set that disappears between scrapes does not linger.
 */
export function renderMetrics(registry: MetricsRegistry, snapshot: MetricsSnapshot): string {
  const { runtime, readiness, mining, accounting } = snapshot;
  const projection = publicMiningStatus();
  const observability = readMiningObservability();
  const samples: GaugeSample[] = [
    {
      name: "glyph_pool_build_info",
      help: "Build and environment identity of this pool process.",
      labels: { version: snapshot.version, environment: snapshot.environment },
      value: 1,
    },
    {
      name: "glyph_pool_up",
      help: "Always 1 while the process serves metrics.",
      labels: {},
      value: 1,
    },
    {
      name: "glyph_pool_process_start_time_seconds",
      help: "Unix timestamp when the process started.",
      labels: {},
      value: snapshot.now / 1000 - snapshot.uptimeSeconds,
    },
    {
      name: "glyph_pool_process_uptime_seconds",
      help: "Process uptime in seconds.",
      labels: {},
      value: snapshot.uptimeSeconds,
    },
    {
      name: "glyph_pool_process_resident_memory_bytes",
      help: "Resident memory size in bytes.",
      labels: {},
      value: snapshot.memory.rss,
    },
    {
      name: "glyph_pool_process_heap_used_bytes",
      help: "JavaScript heap used in bytes.",
      labels: {},
      value: snapshot.memory.heapUsed,
    },
    {
      name: "glyph_pool_process_heap_total_bytes",
      help: "JavaScript heap total in bytes.",
      labels: {},
      value: snapshot.memory.heapTotal,
    },
    {
      name: "glyph_pool_mining_runtime_info",
      help: "Mining runtime component states; one series per scrape.",
      labels: {
        mode: projection.mode ?? runtime.mode,
        provider: projection.provider ?? "disabled",
        scorer: projection.scorer ?? "disabled",
        gateway: projection.gateway ?? "unmounted",
      },
      value: 1,
    },
    {
      name: "glyph_pool_mining_runtime_degraded",
      help: "1 when the mining runtime is not active.",
      labels: {},
      value: runtime.mode === "active" ? 0 : 1,
    },
    {
      name: "glyph_pool_mining_provider_configured",
      help: "1 when a provider base URL and token are configured.",
      labels: {},
      value: runtime.provider.configured ? 1 : 0,
    },
    {
      name: "glyph_pool_mining_provider_running",
      help: "1 while the provider job source and submission worker are running.",
      labels: {},
      value: runtime.provider.running ? 1 : 0,
    },
    {
      name: "glyph_pool_mining_scorer_configured",
      help: "1 when a scorer URL is configured.",
      labels: {},
      value: runtime.scorer.configured ? 1 : 0,
    },
    {
      name: "glyph_pool_mining_scorer_ready_observed",
      help: "1 once the scorer readiness probe has produced an observation.",
      labels: {},
      value: runtime.scorer.ready === null ? 0 : 1,
    },
    {
      name: "glyph_pool_mining_gateway_mounted",
      help: "1 when the GPP/1 gateway is mounted.",
      labels: {},
      value: runtime.gateway.mounted ? 1 : 0,
    },
  ];

  if (runtime.provider.feed) {
    const feed = runtime.provider.feed;
    samples.push(
      {
        name: "glyph_pool_mining_provider_sse_info",
        help: "Provider SSE feed state; one series per scrape while the feed exists.",
        labels: { state: feed.state },
        value: 1,
      },
      {
        name: "glyph_pool_mining_provider_sse_connected",
        help: "1 while the provider SSE feed is connected and delivering events.",
        labels: {},
        value: feed.state === "live" ? 1 : 0,
      },
    );
    if (feed.lastEventAt !== null) {
      samples.push({
        name: "glyph_pool_mining_provider_sse_last_event_timestamp_seconds",
        help: "Unix timestamp of the last provider SSE event.",
        labels: {},
        value: feed.lastEventAt / 1000,
      });
    }
  }

  if (accounting?.ledger) {
    const ledger = accounting.ledger;
    samples.push(
      {
        name: "glyph_pool_ledger_transactions",
        help: "Ledger transactions visible to the integrity sweep.",
        labels: {},
        value: ledger.transactions,
      },
      {
        name: "glyph_pool_ledger_imbalance",
        help: "Unbalanced ledger transactions; must be 0.",
        labels: {},
        value: ledger.unbalancedTransactions,
      },
      {
        name: "glyph_pool_ledger_duplicate_idempotency_keys",
        help: "Ledger idempotency keys used by more than one transaction; must be 0.",
        labels: {},
        value: ledger.duplicateIdempotencyKeys,
      },
      {
        name: "glyph_pool_ledger_integrity_checked_timestamp_seconds",
        help: "Unix timestamp of the integrity sweep behind the ledger gauges.",
        labels: {},
        value: ledger.checkedAt / 1000,
      },
    );
  }

  if (accounting?.payouts) {
    const payouts = accounting.payouts;
    for (const [status, requests] of Object.entries(payouts.byStatus)) {
      samples.push({
        name: "glyph_pool_payout_requests",
        help: "Payout requests by status.",
        labels: { status },
        value: requests,
      });
    }
    samples.push(
      {
        name: "glyph_pool_payout_pending_requests",
        help: "Payout requests awaiting approval or payment.",
        labels: {},
        value: payouts.pendingRequests,
      },
      {
        name: "glyph_pool_payout_pending_amount",
        help: "Total amount of requested/approved payouts in ledger units.",
        labels: {},
        value: payouts.pendingAmount,
      },
    );
  }

  if (observability.providerStateFetchedAt !== null) {
    samples.push({
      name: "glyph_pool_provider_assignment_age_seconds",
      help: "Age of the last successful provider assignment/context/anchor snapshot.",
      labels: {},
      value: Math.max(0, snapshot.now - observability.providerStateFetchedAt) / 1000,
    });
  }

  const gateway = observability.gateway;
  if (gateway) {
    samples.push(
      {
        name: "glyph_pool_ws_sessions",
        help: "Authenticated GPP/1 sessions past handshake.",
        labels: {},
        value: gateway.sessions,
      },
      {
        name: "glyph_pool_ws_pending_shares",
        help: "Share frames currently in flight across sessions.",
        labels: {},
        value: gateway.pendingShares,
      },
      {
        name: "glyph_pool_ws_shares_received",
        help: "Share frames admitted to processing since gateway creation.",
        labels: {},
        value: gateway.sharesReceived,
      },
      {
        name: "glyph_pool_ws_backpressure_events",
        help: "Shares rejected with BACKPRESSURE since gateway creation.",
        labels: {},
        value: gateway.backpressureEvents,
      },
    );
  }

  const shareQueue = observability.shareQueue;
  if (shareQueue) {
    samples.push(
      {
        name: "glyph_pool_share_queue_depth",
        help: "Durable share queue entries by list state.",
        labels: { state: "ready" },
        value: shareQueue.ready,
      },
      {
        name: "glyph_pool_share_queue_depth",
        help: "Durable share queue entries by list state.",
        labels: { state: "processing" },
        value: shareQueue.processing,
      },
      {
        name: "glyph_pool_share_queue_depth",
        help: "Durable share queue entries by list state.",
        labels: { state: "dead" },
        value: shareQueue.dead,
      },
      {
        name: "glyph_pool_share_queue_tasks",
        help: "Share queue task outcomes since worker start.",
        labels: { state: "claimed" },
        value: shareQueue.claimed,
      },
      {
        name: "glyph_pool_share_queue_tasks",
        help: "Share queue task outcomes since worker start.",
        labels: { state: "completed" },
        value: shareQueue.completed,
      },
      {
        name: "glyph_pool_share_queue_tasks",
        help: "Share queue task outcomes since worker start.",
        labels: { state: "retried" },
        value: shareQueue.retried,
      },
      {
        name: "glyph_pool_share_queue_tasks",
        help: "Share queue task outcomes since worker start.",
        labels: { state: "dead_lettered" },
        value: shareQueue.deadLettered,
      },
      {
        name: "glyph_pool_share_queue_errors",
        help: "Share queue worker errors since start.",
        labels: {},
        value: shareQueue.errors,
      },
    );
  }

  if (runtime.scorer.ready !== null) {
    samples.push({
      name: "glyph_pool_mining_scorer_ready",
      help: "Last observed scorer readiness; absent until the first probe.",
      labels: {},
      value: runtime.scorer.ready ? 1 : 0,
    });
  }

  for (const reason of runtime.reasons) {
    samples.push({
      name: "glyph_pool_mining_runtime_reason",
      help: "Active degraded/stopped reason codes; one series per reason.",
      labels: { reason },
      value: 1,
    });
  }

  if (readiness) {
    samples.push(
      {
        name: "glyph_pool_ready",
        help: "1 when every mandatory readiness check passes.",
        labels: {},
        value: readiness.ready ? 1 : 0,
      },
      {
        name: "glyph_pool_readiness_check_ok",
        help: "1 when a readiness check is ok or deliberately not configured.",
        labels: { check: "database" },
        value: readinessCheckOk(readiness.checks.database),
      },
      {
        name: "glyph_pool_readiness_check_ok",
        help: "1 when a readiness check is ok or deliberately not configured.",
        labels: { check: "migrations" },
        value: readinessCheckOk(readiness.checks.migrations),
      },
      {
        name: "glyph_pool_readiness_check_ok",
        help: "1 when a readiness check is ok or deliberately not configured.",
        labels: { check: "redis" },
        value: readinessCheckOk(readiness.checks.redis),
      },
    );
  }

  samples.push({
    name: "glyph_pool_mining_metrics_available",
    help: "1 when the current-epoch mining aggregates were read successfully.",
    labels: {},
    value: mining ? 1 : 0,
  });

  if (mining) {
    const epoch = String(mining.epoch);
    samples.push(
      {
        name: "glyph_pool_mining_epoch",
        help: "Latest epoch with a durable job, or the requested epoch.",
        labels: {},
        value: mining.epoch,
      },
      {
        name: "glyph_pool_mining_jobs",
        help: "Durable jobs in the epoch.",
        labels: { epoch },
        value: mining.jobs,
      },
      {
        name: "glyph_pool_mining_shares",
        help: "Durable shares in the epoch by status.",
        labels: { epoch, status: "all" },
        value: mining.shares,
      },
      {
        name: "glyph_pool_mining_shares",
        help: "Durable shares in the epoch by status.",
        labels: { epoch, status: "accepted" },
        value: mining.accepted,
      },
      {
        name: "glyph_pool_mining_shares",
        help: "Durable shares in the epoch by status.",
        labels: { epoch, status: "pending" },
        value: mining.pending,
      },
      {
        name: "glyph_pool_mining_shares",
        help: "Durable shares in the epoch by status.",
        labels: { epoch, status: "rejected" },
        value: mining.rejected,
      },
      {
        name: "glyph_pool_mining_shares",
        help: "Durable shares in the epoch by status.",
        labels: { epoch, status: "blocked" },
        value: mining.blocked,
      },
      {
        name: "glyph_pool_mining_qualified_identities",
        help: "Provider identities with at least one accepted or accepted-uncommitted share.",
        labels: { epoch },
        value: mining.qualifiedIdentities,
      },
    );
  }

  return `${registry.render()}${renderGauges(samples)}`;
}
