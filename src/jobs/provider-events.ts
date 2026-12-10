import { eq } from "drizzle-orm";
import { type Db, db } from "../db/client.ts";
import { metrics } from "../observability/metrics.ts";
import {
  type AntAnchorEvent,
  type AntEventMeta,
  type AntEventsOptions,
  type AntPhase,
  isProviderError,
  type ProviderErrorCode,
} from "../provider/index.ts";
import { providerEventCursors } from "./schema.ts";

/** The provider event surface the feed needs; `ProviderClient` satisfies it. */
export interface ProviderEventClient {
  antEvents(options?: AntEventsOptions): Promise<void>;
}

/** Durable position in one provider event feed. */
export interface ProviderEventCursorStore {
  read(): Promise<string | null>;
  write(cursor: string | null): Promise<void>;
}

/** Cursor feed key; one provider credential serves one ant feed per process. */
export const PROVIDER_EVENT_FEED = "ant";

/** Cursor store for tests and degraded/no-database composition. */
export class MemoryProviderEventCursorStore implements ProviderEventCursorStore {
  #cursor: string | null;

  constructor(cursor: string | null = null) {
    this.#cursor = cursor;
  }

  async read(): Promise<string | null> {
    return this.#cursor;
  }

  async write(cursor: string | null): Promise<void> {
    this.#cursor = cursor;
  }
}

/** Postgres-backed cursor; a missing row means the feed has never connected. */
export class PostgresProviderEventCursorStore implements ProviderEventCursorStore {
  readonly #database: Db;
  readonly #feed: string;

  constructor(options: { database?: Db; feed?: string } = {}) {
    this.#database = options.database ?? db;
    this.#feed = options.feed ?? PROVIDER_EVENT_FEED;
  }

  async read(): Promise<string | null> {
    const [row] = await this.#database
      .select({ cursor: providerEventCursors.cursor })
      .from(providerEventCursors)
      .where(eq(providerEventCursors.feed, this.#feed))
      .limit(1);
    return row?.cursor ?? null;
  }

  async write(cursor: string | null): Promise<void> {
    await this.#database
      .insert(providerEventCursors)
      .values({ feed: this.#feed, cursor, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: providerEventCursors.feed,
        set: { cursor, updatedAt: new Date() },
      });
  }
}

export type ProviderEvent =
  | { type: "phase"; phase: AntPhase; meta: AntEventMeta }
  | { type: "anchor"; anchor: AntAnchorEvent; meta: AntEventMeta }
  | { type: "unknown"; name: string; data: string; meta: AntEventMeta }
  | { type: "resync"; reason: string };

/** A subscriber only marks state dirty; it never does provider I/O itself. */
export type ProviderEventListener = (event: ProviderEvent) => void | Promise<void>;

export type ProviderEventFeedState = "starting" | "live" | "degraded" | "stopped";

export interface ProviderEventFeedStatus {
  state: ProviderEventFeedState;
  /** Events applied and dispatched to subscribers. */
  events: number;
  reconnects: number;
  resyncs: number;
  lastEventAt: number | null;
  lastErrorCode: ProviderErrorCode | "unknown" | null;
}

export interface ProviderEventFeedOptions {
  client: ProviderEventClient;
  cursorStore?: ProviderEventCursorStore;
  clock?: () => number;
  /** Bounded fan-out; one job source and one session pusher is the normal set. */
  maxSubscribers?: number;
  onStatus?: (status: ProviderEventFeedStatus) => void;
}

/**
 * Follows `GET /v1/ant/events` and fans phase/anchor changes out to subscribers.
 *
 * The provider client owns reconnection, jitter and cursor resync. This feed
 * only persists the cursor after subscribers applied an event, keeps the
 * subscriber set bounded, and exposes status for runtime metrics. Failing to
 * open the stream is not fatal for job issuance: the job source keeps polling,
 * so this degrades instead of stopping the pool.
 */
export class ProviderEventFeed {
  readonly #client: ProviderEventClient;
  readonly #cursorStore: ProviderEventCursorStore;
  readonly #clock: () => number;
  readonly #maxSubscribers: number;
  readonly #onStatus: ((status: ProviderEventFeedStatus) => void) | undefined;
  readonly #listeners = new Set<ProviderEventListener>();

  #controller: AbortController | null = null;
  #run: Promise<void> | null = null;
  #cursor: string | null = null;
  #cursorWrites: Promise<void> = Promise.resolve();
  #publishChain: Promise<void> = Promise.resolve();
  #connects = 0;
  #status: ProviderEventFeedStatus = {
    state: "stopped",
    events: 0,
    reconnects: 0,
    resyncs: 0,
    lastEventAt: null,
    lastErrorCode: null,
  };

  constructor(options: ProviderEventFeedOptions) {
    this.#client = options.client;
    this.#cursorStore = options.cursorStore ?? new MemoryProviderEventCursorStore();
    this.#clock = options.clock ?? Date.now;
    this.#maxSubscribers = options.maxSubscribers ?? 8;
    this.#onStatus = options.onStatus;
    if (!Number.isInteger(this.#maxSubscribers) || this.#maxSubscribers <= 0) {
      throw new Error("provider event feed maxSubscribers must be a positive integer");
    }
  }

  get running(): boolean {
    return this.#controller !== null;
  }

  status(): ProviderEventFeedStatus {
    return { ...this.#status };
  }

  /** Returns an unsubscribe function; duplicate listener objects are ignored. */
  subscribe(listener: ProviderEventListener): () => void {
    if (!this.#listeners.has(listener)) {
      if (this.#listeners.size >= this.#maxSubscribers) {
        throw new Error(`provider event feed supports at most ${this.#maxSubscribers} listeners`);
      }
      this.#listeners.add(listener);
    }
    return () => {
      this.#listeners.delete(listener);
    };
  }

  start(): void {
    if (this.#controller) return;
    const controller = new AbortController();
    this.#controller = controller;
    this.#updateStatus({ state: "starting", lastErrorCode: null });
    this.#run = this.#follow(controller.signal).finally(() => {
      if (this.#controller === controller) {
        this.#controller = null;
        this.#run = null;
      }
    });
  }

  async stop(): Promise<void> {
    const controller = this.#controller;
    const run = this.#run;
    this.#controller = null;
    this.#run = null;
    controller?.abort();
    if (run) await run.catch(() => undefined);
    this.#updateStatus({ state: "stopped" });
  }

  async #follow(signal: AbortSignal): Promise<void> {
    try {
      this.#cursor = await this.#cursorStore.read();
    } catch {
      this.#cursor = null;
    }

    try {
      await this.#client.antEvents({
        signal,
        ...(this.#cursor !== null ? { lastEventId: this.#cursor } : {}),
        onConnect: () => {
          this.#connects += 1;
          if (this.#connects > 1) {
            metrics.incrementCounter(
              "glyph_pool_provider_sse_reconnects_total",
              "Provider SSE stream connections after the first.",
            );
          }
          this.#updateStatus({
            state: "live",
            reconnects: this.#connects - 1,
            lastErrorCode: null,
          });
        },
        onPhase: async (phase, meta) => {
          await this.#dispatch({ type: "phase", phase, meta });
        },
        onAnchor: async (anchor, meta) => {
          await this.#dispatch({ type: "anchor", anchor, meta });
        },
        onUnknownEvent: (name, data, meta) => {
          metrics.incrementCounter(
            "glyph_pool_provider_sse_events_total",
            "Provider SSE events applied by event type.",
            { event: "unknown" },
          );
          this.#markLive();
          void this.#publish({ type: "unknown", name, data, meta });
          if (meta.id !== null) void this.#persistCursor(meta.id);
        },
        onResync: (reason) => {
          this.#cursor = null;
          metrics.incrementCounter(
            "glyph_pool_provider_sse_resyncs_total",
            "Provider SSE cursor resyncs after the provider rejected Last-Event-ID.",
          );
          void this.#persistCursor(null);
          this.#updateStatus({
            state: "degraded",
            resyncs: this.#status.resyncs + 1,
          });
          void this.#publish({ type: "resync", reason });
        },
        onError: (error) => {
          const code = isProviderError(error) ? error.code : "unknown";
          metrics.incrementCounter(
            "glyph_pool_provider_sse_errors_total",
            "Provider SSE stream errors by provider error code.",
            { code },
          );
          this.#updateStatus({ state: "degraded", lastErrorCode: code });
        },
      });
      if (!signal.aborted) {
        this.#updateStatus({ state: "degraded" });
      }
    } catch (error) {
      if (signal.aborted) return;
      const code = isProviderError(error) ? error.code : "unknown";
      metrics.incrementCounter(
        "glyph_pool_provider_sse_errors_total",
        "Provider SSE stream errors by provider error code.",
        { code },
      );
      this.#updateStatus({ state: "degraded", lastErrorCode: code });
    } finally {
      if (signal.aborted) this.#updateStatus({ state: "stopped" });
    }
  }

  async #dispatch(event: Extract<ProviderEvent, { type: "phase" | "anchor" }>): Promise<void> {
    this.#markLive();
    metrics.incrementCounter(
      "glyph_pool_provider_sse_events_total",
      "Provider SSE events applied by event type.",
      { event: event.type },
    );
    await this.#publish(event);
    // The client advances `Last-Event-ID` after this handler returns, so the
    // cursor is written only after subscribers saw the event.
    if (event.meta.id !== null) {
      await this.#persistCursor(event.meta.id);
    }
  }

  #markLive(): void {
    this.#updateStatus({
      state: "live",
      events: this.#status.events + 1,
      lastEventAt: this.#clock(),
      lastErrorCode: null,
    });
  }

  async #publish(event: ProviderEvent): Promise<void> {
    const run = this.#publishChain.then(async () => {
      for (const listener of [...this.#listeners]) {
        try {
          await listener(event);
        } catch {
          // A subscriber failure must not kill the feed or skip the cursor.
        }
      }
    });
    this.#publishChain = run;
    await run;
  }

  async #persistCursor(cursor: string | null): Promise<void> {
    this.#cursor = cursor;
    // Serialize writes so a resync clear can never race past the event that
    // followed it and resurrect a rejected cursor.
    this.#cursorWrites = this.#cursorWrites.then(async () => {
      try {
        await this.#cursorStore.write(cursor);
      } catch {
        metrics.incrementCounter(
          "glyph_pool_provider_sse_cursor_errors_total",
          "Provider SSE cursor persistence failures; the in-memory cursor still reconnects.",
        );
      }
    });
    await this.#cursorWrites;
  }

  #updateStatus(patch: Partial<ProviderEventFeedStatus>): void {
    this.#status = { ...this.#status, ...patch };
    try {
      this.#onStatus?.(this.status());
    } catch {
      // Status reporting is observability only; never break the feed for it.
    }
  }
}

export function createProviderEventFeed(options: ProviderEventFeedOptions): ProviderEventFeed {
  return new ProviderEventFeed(options);
}
