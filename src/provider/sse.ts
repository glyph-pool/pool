import {
  type AntAnchorEvent,
  type AntPhase,
  antEventAnchorSchema,
  antPhaseSchema,
} from "./contracts.ts";
import {
  isProviderError,
  isTerminalProviderError,
  type ProviderError,
  ProviderProtocol,
  ProviderUnavailable,
} from "./errors.ts";
import { backoffDelay, readErrorText, type Sleep } from "./http.ts";
import type { EventStreamConnection, ProviderTransport } from "./transport.ts";

export interface RawSseEvent {
  id: string | null;
  event: string | null;
  /** Empty only for a standalone `retry:` control block, which has no handler. */
  data: string;
  retry: number | null;
}

/** Incremental parser for the `text/event-stream` wire format. */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<RawSseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let id: string | null = null;
  let event: string | null = null;
  let retry: number | null = null;
  let dataLines: string[] = [];

  const dispatch = (): RawSseEvent | null => {
    // A block with no `data` still carries protocol meaning when it sets
    // `retry`; the caller applies the new reconnection time without dispatching
    // a domain handler. Comment heartbeats and id-only blocks stay dropped.
    if (dataLines.length === 0 && retry === null) {
      id = null;
      event = null;
      retry = null;
      return null;
    }
    const dispatched: RawSseEvent = { id, event, data: dataLines.join("\n"), retry };
    id = null;
    event = null;
    retry = null;
    dataLines = [];
    return dispatched;
  };

  const applyLine = (rawLine: string): RawSseEvent | null => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      return dispatch();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    switch (field) {
      case "id":
        id = value;
        break;
      case "event":
        event = value;
        break;
      case "data":
        dataLines.push(value);
        break;
      case "retry": {
        const parsed = Number(value);
        if (Number.isInteger(parsed) && parsed >= 0) {
          retry = parsed;
        }
        break;
      }
      default:
        break;
    }
    return null;
  };

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const dispatched = applyLine(line);
        if (dispatched) {
          yield dispatched;
        }
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const dispatched = applyLine(buffer);
      if (dispatched) {
        yield dispatched;
      }
    }
    const trailing = dispatch();
    if (trailing) {
      yield trailing;
    }
  } finally {
    reader.releaseLock();
  }
}

async function* readableEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<RawSseEvent> {
  try {
    yield* parseSseStream(stream);
  } catch (error) {
    if (isProviderError(error)) {
      throw error;
    }
    throw new ProviderUnavailable("Provider ant.events stream failed", { cause: error });
  }
}

export interface AntEventMeta {
  id: string | null;
  retry: number | null;
}

export interface AntEventsOptions {
  signal?: AbortSignal;
  lastEventId?: string;
  /** Called once each time a stream response is accepted, before events. */
  onConnect?: () => void;
  retryMs?: number;
  requestId?: string;
  onPhase?: (phase: AntPhase, meta: AntEventMeta) => void | Promise<void>;
  onAnchor?: (anchor: AntAnchorEvent, meta: AntEventMeta) => void | Promise<void>;
  onUnknownEvent?: (name: string, data: string, meta: AntEventMeta) => void;
  onError?: (error: ProviderError) => void;
  onResync?: (reason: string) => void;
}

export interface AntEventsConfig {
  retryMs: number;
  maxRetryMs: number;
  random: () => number;
  sleep: Sleep;
}

function parseEventJson(data: string, operation: string): unknown {
  try {
    return JSON.parse(data);
  } catch (error) {
    throw new ProviderProtocol(`Provider ${operation} event contained malformed JSON`, {
      cause: error,
    });
  }
}

function validationSummary(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export class AntEventStream {
  readonly #transport: ProviderTransport;
  readonly #config: AntEventsConfig;

  constructor(transport: ProviderTransport, config: AntEventsConfig) {
    this.#transport = transport;
    this.#config = config;
  }

  async run(options: AntEventsOptions = {}): Promise<void> {
    const signal = options.signal;
    let lastEventId = options.lastEventId;
    let baseRetry = Math.max(0, options.retryMs ?? this.#config.retryMs);
    let reconnectDelay = baseRetry;

    while (!signal?.aborted) {
      let connection: EventStreamConnection | undefined;
      let lastError: ProviderError | undefined;
      try {
        connection = await this.#transport.openEventStream({
          operation: "ant.events",
          path: "/v1/ant/events",
          ...(lastEventId !== undefined ? { lastEventId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
        });
        const response = connection.response;
        if (!response.ok) {
          const body = await readErrorText(response);
          const error = this.#transport.errorFromResponse(response, "ant.events", body);
          if (response.status === 400 || response.status === 404 || response.status === 410) {
            lastEventId = undefined;
            options.onResync?.(`Provider rejected the event cursor with HTTP ${response.status}`);
            baseRetry = Math.max(0, options.retryMs ?? this.#config.retryMs);
            reconnectDelay = baseRetry;
            options.onError?.(error);
          } else {
            throw error;
          }
        } else if (!response.body) {
          throw new ProviderProtocol("Provider ant.events stream had no body", {
            status: response.status,
          });
        } else {
          options.onConnect?.();
          for await (const raw of readableEvents(response.body)) {
            if (raw.retry !== null) {
              baseRetry = Math.max(0, raw.retry);
            }
            reconnectDelay = baseRetry;
            if (raw.event === null && raw.data.length === 0) {
              // Standalone `retry:` control block: no domain event to dispatch.
              if (raw.id !== null) {
                lastEventId = raw.id;
              }
              continue;
            }
            const meta: AntEventMeta = { id: raw.id, retry: raw.retry };
            if (raw.event === "phase") {
              const value = parseEventJson(raw.data, "ant.events");
              const parsed = antPhaseSchema.safeParse(value);
              if (!parsed.success) {
                throw new ProviderProtocol(
                  `Provider ant.events phase event was invalid (${validationSummary(parsed.error)})`,
                );
              }
              await options.onPhase?.(parsed.data, meta);
            } else if (raw.event === "anchor") {
              const value = parseEventJson(raw.data, "ant.events");
              const parsed = antEventAnchorSchema.safeParse(value);
              if (!parsed.success) {
                throw new ProviderProtocol(
                  `Provider ant.events anchor event was invalid (${validationSummary(parsed.error)})`,
                );
              }
              await options.onAnchor?.(parsed.data, meta);
            } else {
              options.onUnknownEvent?.(raw.event ?? "message", raw.data, meta);
            }
            if (raw.id !== null) {
              lastEventId = raw.id;
            }
          }
        }
      } catch (error) {
        if (signal?.aborted) {
          return;
        }
        if (!isProviderError(error)) {
          throw error;
        }
        lastError = error;
        options.onError?.(lastError);
        if (isTerminalProviderError(lastError)) {
          throw lastError;
        }
      } finally {
        if (connection) {
          try {
            await connection.response.body?.cancel();
          } catch {
            // The stream may already be closed or still locked by the parser.
          }
          connection.dispose();
        }
      }

      if (signal?.aborted) {
        return;
      }
      const wait =
        lastError?.retryAfterMs ??
        backoffDelay(1, reconnectDelay, this.#config.maxRetryMs, this.#config.random);
      try {
        await this.#config.sleep(wait, signal);
      } catch (error) {
        if (signal?.aborted) {
          return;
        }
        throw error;
      }
      reconnectDelay = Math.min(this.#config.maxRetryMs, Math.max(1, reconnectDelay * 2));
    }
  }
}
