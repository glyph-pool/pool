import { decodeMessagePack, encodeMessagePack } from "../protocol/framing.ts";
import { backoffDelay, defaultSleep, isAbortError, requestAbort } from "../provider/http.ts";
import {
  ScorerHttpError,
  ScorerInputError,
  ScorerProtocolError,
  ScorerTimeoutError,
  ScorerTransportError,
} from "./errors.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (milliseconds: number) => Promise<void>;

const SCORE_PATH = "/v1/score";
const ANN_SHAPE_PATH = "/v1/ann-shape";
const PROBE_PATH = "/v1/probe";
const CPROBE_PATH = "/v1/cprobe";
const MOVES_PATH = "/v1/moves";
const CRAFT_PATH = "/v1/craft";
const CHANGES_PATH = "/v1/changes";
const SCORE_BATCH_PATH = "/v1/score-batch";
const HEALTH_PATH = "/healthz";
const READY_PATH = "/readyz";

export const SCORER_SCHEMA = 1;
export const BPP9000_ALGORITHM = "bpp9000";
export const SCORE_MAX_BATCH = 64;
export const SCORER_MAX_BODY_BYTES = 8 * 1024 * 1024;

export const SCORE_STATUSES = [
  "scored",
  "invalid_nonce",
  "task_hash_mismatch",
  "invalid_task",
  "invalid_ann",
  "invalid_parent_shift",
  "invalid_request",
  "walk_timeout",
  "deadline_exceeded",
  "internal",
] as const;

export type ScoreStatus = (typeof SCORE_STATUSES)[number];

const SCORE_STATUS_SET: ReadonlySet<string> = new Set(SCORE_STATUSES);

/** The `task` map carried by `/v1/score`, exactly as the scorer canonicalises it. */
export interface ScorerTaskRequest {
  task_id: string;
  task_hash: Uint8Array;
  epoch: number;
  mining_seed: Uint8Array;
  anchor_tick_digest: Uint8Array;
  shift_limit: number;
  max_mutations: number;
  targets: Uint8Array;
}

export interface ScoreRequest {
  schema: typeof SCORER_SCHEMA;
  request_id: string;
  algorithm: typeof BPP9000_ALGORITHM;
  task: ScorerTaskRequest;
  parent: { ann: Uint8Array; shift: number };
  public_key: Uint8Array;
  nonce: Uint8Array;
  deadline_ms?: number;
}

export interface ScoreErrorDetail {
  code: string;
  message: string;
}

export interface ScoreResult {
  schema: typeof SCORER_SCHEMA;
  requestId: string;
  taskId: string;
  status: ScoreStatus;
  score?: number;
  shift?: number;
  rankingKey?: number;
  parentError?: number;
  parentShift?: number;
  error?: ScoreErrorDetail;
}

export interface ScorerHealth {
  status: "ok";
  scorerVersion: string;
  backend: string;
}

export type ScorerReadiness =
  | {
      ready: true;
      scorerVersion: string;
      backend: string;
      algorithms: string[];
      workers: number;
    }
  | { ready: false; reason: string };

export interface ScorerOperationOptions {
  /** Epoch mining seed; selects the scorer's context. */
  seed: Uint8Array;
  deadlineMs?: number;
  requestId?: string;
}

export interface AnnShape {
  control: number;
  output: number;
  core: number;
  cone: number;
  readers: number;
  coupled: boolean;
  free: number;
}

export interface ScorerMove {
  slot: number;
  target: number;
}

export interface ScorerProbeRow extends ScorerMove {
  error: number;
  shift: number;
}

export interface ScorerMoveResult {
  error: number;
  shift: number;
  rankingKey: number;
  ann: Uint8Array;
}

export interface ScorerCraftHit {
  counter: bigint;
  k: number;
}

export interface ScorerChange {
  step: number;
  index: number;
  slot: number;
  target: number;
}

export interface ScorerCraftResult {
  hits: ScorerCraftHit[];
  tries: bigint;
}

export interface ScorerHttpClientOptions {
  /** Origin (plus optional path prefix) of the scorer service, e.g. `http://scorer:4100`. */
  baseUrl: string;
  /** Per-attempt wall clock limit. The core AVX2 walk can take ~7 s. */
  timeoutMs?: number;
  /** Total attempts for 5xx/429 and transient transport failures. */
  maxAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxResponseBytes?: number;
  fetch?: FetchLike;
  sleep?: Sleep;
  random?: () => number;
  now?: () => number;
}

function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError("scorer base URL is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("scorer base URL must use http or https");
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new TypeError("scorer base URL must not contain a query or fragment");
  }
  return url.toString().replace(/\/+$/, "");
}

function mediaType(value: string | null): string {
  return (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function isMap(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array) &&
    !(value instanceof Map)
  );
}

interface UintField {
  ok: boolean;
  value?: number;
}

function readUint(map: Record<string, unknown>, key: string, maximum: number): UintField {
  const raw = map[key];
  let value: number | undefined;
  if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    value = raw;
  } else if (typeof raw === "bigint" && raw >= 0n && raw <= BigInt(maximum)) {
    value = Number(raw);
  }
  if (value === undefined || value < 0 || value > maximum) {
    return { ok: false };
  }
  return { ok: true, value };
}

function readString(map: Record<string, unknown>, key: string): string | undefined {
  const raw = map[key];
  return typeof raw === "string" ? raw : undefined;
}

function parseErrorDetail(value: unknown): ScoreErrorDetail {
  if (!isMap(value)) {
    throw new ScorerProtocolError("scorer error detail must be a map");
  }
  const code = readString(value, "code");
  const message = readString(value, "message");
  if (code === undefined || code.length === 0 || message === undefined) {
    throw new ScorerProtocolError("scorer error detail is missing a code or message");
  }
  return { code, message };
}

function expectRequestId(result: Record<string, unknown>, expected: string): string {
  const requestId = readString(result, "request_id");
  if (requestId !== expected) {
    throw new ScorerProtocolError("scorer result echoed a different request_id");
  }
  return requestId;
}

function expectTaskId(result: Record<string, unknown>, expected: string): string {
  const taskId = readString(result, "task_id");
  if (taskId !== expected) {
    throw new ScorerProtocolError("scorer result echoed a different task_id");
  }
  return taskId;
}

/** Strictly parse one `/v1/score` result body. */
export function parseScoreResult(body: Uint8Array, expected: ScoreRequest): ScoreResult {
  let decoded: unknown;
  try {
    decoded = decodeMessagePack(body);
  } catch {
    throw new ScorerProtocolError("scorer result is not valid MessagePack");
  }
  if (!isMap(decoded)) {
    throw new ScorerProtocolError("scorer result must be a map");
  }
  if (readUint(decoded, "schema", 0xff).value !== SCORER_SCHEMA) {
    throw new ScorerProtocolError("scorer result schema is not 1");
  }
  const requestId = expectRequestId(decoded, expected.request_id);
  const taskId = expectTaskId(decoded, expected.task.task_id);
  const status = readString(decoded, "status");
  if (status === undefined || !SCORE_STATUS_SET.has(status)) {
    throw new ScorerProtocolError("scorer result status is unknown");
  }
  const typedStatus = status as ScoreStatus;

  if (typedStatus !== "scored") {
    return {
      schema: SCORER_SCHEMA,
      requestId,
      taskId,
      status: typedStatus,
      error: parseErrorDetail(decoded.error),
    };
  }

  const score = readUint(decoded, "score", 8_760);
  const shift = readUint(decoded, "shift", 168);
  const rankingKey = readUint(decoded, "ranking_key", 0xffffffff);
  if (!score.ok || !shift.ok || !rankingKey.ok) {
    throw new ScorerProtocolError("scored result is missing score, shift, or ranking_key");
  }
  const expectedRanking = ((0xffff - (shift.value as number)) << 16) | (score.value as number);
  // The packed key is defined as an unsigned value; normalise before comparing.
  if ((rankingKey.value as number) >>> 0 !== expectedRanking >>> 0) {
    throw new ScorerProtocolError("scored result ranking_key is inconsistent");
  }

  const hasParentError = decoded.parent_error !== undefined && decoded.parent_error !== null;
  const hasParentShift = decoded.parent_shift !== undefined && decoded.parent_shift !== null;
  if (hasParentError !== hasParentShift) {
    throw new ScorerProtocolError("scored result half-reports the parent rating");
  }
  const result: ScoreResult = {
    schema: SCORER_SCHEMA,
    requestId,
    taskId,
    status: "scored",
    score: score.value as number,
    shift: shift.value as number,
    rankingKey: rankingKey.value as number,
  };
  if (hasParentError) {
    const parentError = readUint(decoded, "parent_error", 0xffffffff);
    const parentShift = readUint(decoded, "parent_shift", 168);
    if (!parentError.ok || !parentShift.ok) {
      throw new ScorerProtocolError("scored result parent rating is out of range");
    }
    // 0xFFFFFFFF is core's "parent unrated" sentinel, not a protocol failure.
    // Keep the shift: a child that advances beyond the parent shift is still
    // provably deeper even when the parent error could not be rated.
    result.parentError = parentError.value as number;
    result.parentShift = parentShift.value as number;
  }
  return result;
}

function errorCodeFromBody(body: Uint8Array): string | undefined {
  try {
    const decoded = decodeMessagePack(body);
    if (!isMap(decoded)) return undefined;
    const status = readString(decoded, "status");
    if (status !== undefined) return status;
    if (isMap(decoded.error)) return readString(decoded.error, "code");
  } catch {
    // The body is diagnostic only; never fail parsing on it.
  }
  return undefined;
}

async function readBounded(response: Response, maximumBytes: number): Promise<Uint8Array> {
  const body = response.body;
  if (!body) return new Uint8Array(0);
  const declared = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    await body.cancel().catch(() => undefined);
    throw new ScorerProtocolError("scorer response exceeded the configured size limit");
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (total + chunk.value.byteLength > maximumBytes) {
        exceeded = true;
        break;
      }
      chunks.push(chunk.value);
      total += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (exceeded) {
    await body.cancel().catch(() => undefined);
    throw new ScorerProtocolError("scorer response exceeded the configured size limit");
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds * 1_000 : undefined;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

function jsonBody(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new ScorerProtocolError("scorer health response is not valid JSON");
  }
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_RETRY_MAX_MS = 2_000;
const DEFAULT_RESPONSE_BYTES = 1024 * 1024;

/**
 * Minimal MessagePack HTTP client for the internal scorer service.
 *
 * Every scoring request is idempotent by content: `request_id` is a label, and
 * the scorer never caches by it. Retries therefore resend the exact same body.
 * Transport and body errors never include request bytes or identity material.
 */
export class ScorerHttpClient {
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #maxAttempts: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #maxResponseBytes: number;
  readonly #fetch: FetchLike;
  readonly #sleep: Sleep;
  readonly #random: () => number;
  readonly #now: () => number;

  constructor(options: ScorerHttpClientOptions) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxAttempts = options.maxAttempts ?? DEFAULT_ATTEMPTS;
    this.#retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.#retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? DEFAULT_RESPONSE_BYTES;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#sleep = options.sleep ?? ((milliseconds) => defaultSleep(milliseconds));
    this.#random = options.random ?? Math.random;
    this.#now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs <= 0) {
      throw new TypeError("scorer timeout must be a positive integer");
    }
    if (!Number.isSafeInteger(this.#maxAttempts) || this.#maxAttempts < 1) {
      throw new TypeError("scorer maxAttempts must be at least 1");
    }
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  async score(request: ScoreRequest): Promise<ScoreResult> {
    const body = this.#encodeBody(request);
    const response = await this.#send(SCORE_PATH, body);
    return parseScoreResult(response, request);
  }

  async scoreBatch(requests: readonly ScoreRequest[]): Promise<ScoreResult[]> {
    if (requests.length === 0 || requests.length > SCORE_MAX_BATCH) {
      throw new ScorerInputError(`score-batch accepts 1..${SCORE_MAX_BATCH} requests`);
    }
    const ids = new Set<string>();
    for (const request of requests) {
      if (ids.has(request.request_id)) {
        throw new ScorerInputError("score-batch request ids must be unique");
      }
      ids.add(request.request_id);
    }
    const envelope = {
      schema: SCORER_SCHEMA,
      request_id: "batch",
      requests,
    };
    const body = this.#encodeBody(envelope);
    const responseBody = await this.#send(SCORE_BATCH_PATH, body);
    let decoded: unknown;
    try {
      decoded = decodeMessagePack(responseBody);
    } catch {
      throw new ScorerProtocolError("score-batch response is not valid MessagePack");
    }
    if (!isMap(decoded)) {
      throw new ScorerProtocolError("score-batch response must be a map");
    }
    if (readUint(decoded, "schema", 0xff).value !== SCORER_SCHEMA) {
      throw new ScorerProtocolError("score-batch response schema is not 1");
    }
    const results = decoded.results;
    if (!Array.isArray(results) || results.length !== requests.length) {
      throw new ScorerProtocolError("score-batch response did not return one result per request");
    }
    return requests.map((request, index) => {
      const entry = results[index];
      // Re-encode the individual result map so the same strict parser runs on
      // every item. Items are small; this never touches scoring data.
      let bytes: Uint8Array;
      try {
        bytes = encodeMessagePack(entry);
      } catch {
        throw new ScorerProtocolError("score-batch result item is not encodable");
      }
      return parseScoreResult(bytes, request);
    });
  }

  async annShape(options: ScorerOperationOptions, ann: Uint8Array): Promise<AnnShape> {
    const body = this.#operationBody(options, { ann });
    const decoded = await this.#operation(ANN_SHAPE_PATH, body, "shaped");
    return {
      control: this.#uint(decoded, "control", 1023),
      output: this.#uint(decoded, "output", 1023),
      core: this.#uint(decoded, "core", 1024),
      cone: this.#uint(decoded, "cone", 1024),
      readers: this.#uint(decoded, "readers", 3072),
      coupled: decoded.coupled === true,
      free: this.#uint(decoded, "free", 1024),
    };
  }

  async probe(
    options: ScorerOperationOptions,
    input: {
      shiftLimit: number;
      targets: Uint8Array;
      parent: { ann: Uint8Array; shift: number };
      moves?: readonly ScorerMove[];
      slots?: readonly number[];
      cone?: boolean;
      readoutOnly?: boolean;
    },
  ): Promise<ScorerProbeRow[]> {
    const body = this.#operationBody(options, {
      shift_limit: input.shiftLimit,
      targets: input.targets,
      parent: { ann: input.parent.ann, shift: input.parent.shift },
      ...(input.moves === undefined ? {} : { moves: input.moves }),
      ...(input.slots === undefined ? {} : { slots: input.slots }),
      ...(input.cone === undefined ? {} : { cone: input.cone }),
    });
    const decoded = await this.#operation(
      input.readoutOnly ? CPROBE_PATH : PROBE_PATH,
      body,
      "probed",
    );
    if (!Array.isArray(decoded.results)) {
      throw new ScorerProtocolError("probe response is missing results");
    }
    return decoded.results.map((row) => {
      if (!isMap(row)) throw new ScorerProtocolError("probe result must be a map");
      return {
        slot: this.#uint(row, "slot", 3071),
        target: this.#uint(row, "target", 1023),
        error: this.#uint(row, "error", 0xffffffff),
        shift: this.#uint(row, "shift", 168),
      };
    });
  }

  async moves(
    options: ScorerOperationOptions,
    input: {
      shiftLimit: number;
      targets: Uint8Array;
      parent: { ann: Uint8Array; shift: number };
      moves: readonly ScorerMove[];
    },
  ): Promise<ScorerMoveResult> {
    const body = this.#operationBody(options, {
      shift_limit: input.shiftLimit,
      targets: input.targets,
      parent: { ann: input.parent.ann, shift: input.parent.shift },
      moves: input.moves,
    });
    const decoded = await this.#operation(MOVES_PATH, body, "rated");
    if (!(decoded.ann instanceof Uint8Array)) {
      throw new ScorerProtocolError("moves response is missing the child ANN");
    }
    return {
      error: this.#uint(decoded, "error", 0xffffffff),
      shift: this.#uint(decoded, "shift", 168),
      rankingKey: this.#uint(decoded, "ranking_key", Number.MAX_SAFE_INTEGER),
      ann: decoded.ann,
    };
  }

  async changes(
    options: ScorerOperationOptions,
    input: {
      publicKey: Uint8Array;
      nonce: Uint8Array;
      anchorDigest: Uint8Array;
      steps: number;
      maxMutations?: number;
    },
  ): Promise<ScorerChange[]> {
    const body = this.#operationBody(options, {
      public_key: input.publicKey,
      nonce: input.nonce,
      anchor_tick_digest: input.anchorDigest,
      steps: input.steps,
      ...(input.maxMutations === undefined ? {} : { max_mutations: input.maxMutations }),
    });
    const decoded = await this.#operation(CHANGES_PATH, body, "decoded");
    if (!Array.isArray(decoded.changes)) {
      throw new ScorerProtocolError("changes response is missing changes");
    }
    return decoded.changes.map((row) => {
      if (!isMap(row)) throw new ScorerProtocolError("change must be a map");
      return {
        step: this.#uint(row, "step", 999),
        index: this.#uint(row, "index", 9),
        slot: this.#uint(row, "slot", 3071),
        target: this.#uint(row, "target", 1023),
      };
    });
  }

  async craft(
    options: ScorerOperationOptions,
    input: {
      publicKey: Uint8Array;
      anchorDigest: Uint8Array;
      ann: Uint8Array;
      shift?: number;
      l: number;
      k: number;
      spec: string;
      salt?: bigint;
      want: number;
      maxTries?: bigint;
      threads?: number;
    },
  ): Promise<ScorerCraftResult> {
    const body = this.#operationBody(options, {
      public_key: input.publicKey,
      anchor_tick_digest: input.anchorDigest,
      ann: input.ann,
      ...(input.shift === undefined ? {} : { shift: input.shift }),
      l: input.l,
      k: input.k,
      spec: input.spec,
      ...(input.salt === undefined ? {} : { salt: input.salt }),
      want: input.want,
      ...(input.maxTries === undefined ? {} : { max_tries: input.maxTries }),
      ...(input.threads === undefined ? {} : { threads: input.threads }),
    });
    const decoded = await this.#operation(CRAFT_PATH, body, "crafted");
    if (!Array.isArray(decoded.hits)) {
      throw new ScorerProtocolError("craft response is missing hits");
    }
    const hits = decoded.hits.map((hit) => {
      if (!isMap(hit)) throw new ScorerProtocolError("craft hit must be a map");
      const counter = hit.counter;
      if (typeof counter !== "bigint" && typeof counter !== "number") {
        throw new ScorerProtocolError("craft hit counter is invalid");
      }
      return { counter: BigInt(counter), k: this.#uint(hit, "k", 255) };
    });
    const tries = decoded.tries;
    if (typeof tries !== "bigint" && typeof tries !== "number") {
      throw new ScorerProtocolError("craft tries is invalid");
    }
    return { hits, tries: BigInt(tries) };
  }

  async health(): Promise<ScorerHealth> {
    const body = await this.#send(HEALTH_PATH, undefined, "GET");
    const decoded = jsonBody(body);
    if (!isMap(decoded)) throw new ScorerProtocolError("health response must be an object");
    if (decoded.status !== "ok") throw new ScorerProtocolError("health status is not ok");
    const scorerVersion = readString(decoded, "scorer_version");
    const backend = readString(decoded, "backend");
    if (scorerVersion === undefined || backend === undefined) {
      throw new ScorerProtocolError("health response is missing its build identity");
    }
    return { status: "ok", scorerVersion, backend };
  }

  async ready(): Promise<ScorerReadiness> {
    const abort = requestAbort(undefined, this.#timeoutMs);
    try {
      const response = await this.#fetch(`${this.#baseUrl}${READY_PATH}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: abort.signal,
      });
      const body = await readBounded(response, this.#maxResponseBytes);
      const decoded = jsonBody(body);
      if (!isMap(decoded)) throw new ScorerProtocolError("ready response must be an object");
      if (response.status === 200 && decoded.status === "ready") {
        const scorerVersion = readString(decoded, "scorer_version");
        const backend = readString(decoded, "backend");
        const workers = readUint(decoded, "workers", Number.MAX_SAFE_INTEGER);
        const algorithms = decoded.algorithms;
        if (
          scorerVersion === undefined ||
          backend === undefined ||
          !workers.ok ||
          !Array.isArray(algorithms) ||
          !algorithms.every((entry) => typeof entry === "string")
        ) {
          throw new ScorerProtocolError("ready response is missing required fields");
        }
        return {
          ready: true,
          scorerVersion,
          backend,
          algorithms: algorithms as string[],
          workers: workers.value as number,
        };
      }
      if (response.status === 503) {
        return {
          ready: false,
          reason: readString(decoded, "reason") ?? "not_ready",
        };
      }
      throw new ScorerHttpError(response.status, readString(decoded, "reason"));
    } catch (error) {
      if (error instanceof ScorerProtocolError || error instanceof ScorerHttpError) throw error;
      if (abort.timedOut() || isAbortError(error)) {
        throw new ScorerTimeoutError();
      }
      throw new ScorerTransportError("scorer readiness probe failed", { cause: error });
    } finally {
      abort.dispose();
    }
  }

  #encodeBody(value: unknown): Uint8Array {
    let body: Uint8Array;
    try {
      body = encodeMessagePack(value);
    } catch (error) {
      throw new ScorerInputError(
        error instanceof Error
          ? `scorer request could not be encoded: ${error.message}`
          : undefined,
      );
    }
    if (body.byteLength > SCORER_MAX_BODY_BYTES) {
      throw new ScorerInputError("scorer request exceeds the 8 MiB body limit");
    }
    return body;
  }

  async #send(path: string, body: Uint8Array | undefined, method = "POST"): Promise<Uint8Array> {
    let lastStatus: number | undefined;
    let lastCode: string | undefined;
    for (let attempt = 1; attempt <= this.#maxAttempts; attempt += 1) {
      const abort = requestAbort(undefined, this.#timeoutMs);
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}${path}`, {
          method,
          headers:
            body === undefined
              ? { Accept: "application/json" }
              : {
                  "Content-Type": "application/x-msgpack",
                  Accept: "application/x-msgpack",
                },
          ...(body === undefined ? {} : { body }),
          signal: abort.signal,
        });
      } catch (error) {
        abort.dispose();
        if (abort.timedOut() || isAbortError(error)) {
          throw new ScorerTimeoutError();
        }
        if (attempt >= this.#maxAttempts) {
          throw new ScorerTransportError("scorer transport failed after retries", { cause: error });
        }
        await this.#sleep(this.#retryDelay(attempt));
        continue;
      }

      let responseBody: Uint8Array;
      try {
        responseBody = await readBounded(response, this.#maxResponseBytes);
      } catch (error) {
        abort.dispose();
        if (abort.timedOut() || isAbortError(error)) {
          throw new ScorerTimeoutError();
        }
        throw error instanceof ScorerProtocolError
          ? error
          : new ScorerTransportError("scorer response could not be read", { cause: error });
      }
      abort.dispose();

      if (response.status === 200) {
        if (method === "GET") {
          return responseBody;
        }
        if (mediaType(response.headers.get("Content-Type")) !== "application/x-msgpack") {
          throw new ScorerProtocolError("scorer response has the wrong media type");
        }
        return responseBody;
      }

      lastStatus = response.status;
      lastCode = errorCodeFromBody(responseBody) ?? lastCode;

      if (response.status === 429 || (response.status >= 500 && response.status !== 504)) {
        if (attempt >= this.#maxAttempts) {
          throw new ScorerHttpError(response.status, lastCode);
        }
        const retryAfter = parseRetryAfter(response.headers.get("Retry-After"), this.#now());
        const delay =
          retryAfter === undefined
            ? this.#retryDelay(attempt)
            : Math.min(retryAfter, this.#retryMaxMs);
        await this.#sleep(delay);
        continue;
      }
      if (response.status === 504) {
        throw new ScorerTimeoutError(
          lastCode === undefined
            ? "scorer deadline exceeded"
            : `scorer deadline exceeded (${lastCode})`,
        );
      }
      throw new ScorerHttpError(response.status, lastCode);
    }
    throw new ScorerHttpError(lastStatus ?? 0, lastCode);
  }

  #operationBody(options: ScorerOperationOptions, fields: Record<string, unknown>) {
    if (!(options.seed instanceof Uint8Array) || options.seed.byteLength !== 32) {
      throw new ScorerInputError("scorer operation seed must be 32 bytes");
    }
    return {
      schema: SCORER_SCHEMA,
      request_id: options.requestId ?? crypto.randomUUID(),
      mining_seed: options.seed,
      ...(options.deadlineMs === undefined ? {} : { deadline_ms: options.deadlineMs }),
      ...fields,
    };
  }

  async #operation(
    path: string,
    body: Record<string, unknown>,
    expectedStatus: string,
  ): Promise<Record<string, unknown>> {
    const responseBody = await this.#send(path, this.#encodeBody(body));
    let decoded: unknown;
    try {
      decoded = decodeMessagePack(responseBody);
    } catch {
      throw new ScorerProtocolError("scorer operation response is not valid MessagePack");
    }
    if (!isMap(decoded)) throw new ScorerProtocolError("scorer operation response must be a map");
    if (decoded.schema !== SCORER_SCHEMA) {
      throw new ScorerProtocolError("scorer operation schema is not 1");
    }
    if (decoded.status !== expectedStatus) {
      const code = readString(decoded, "code") ?? readString(decoded, "status");
      throw new ScorerHttpError(200, code);
    }
    return decoded;
  }

  #uint(map: Record<string, unknown>, key: string, maximum: number): number {
    const field = readUint(map, key, maximum);
    if (!field.ok || field.value === undefined) {
      throw new ScorerProtocolError(`scorer operation field ${key} is invalid`);
    }
    return field.value;
  }

  #retryDelay(attempt: number): number {
    return Math.max(0, backoffDelay(attempt, this.#retryBaseMs, this.#retryMaxMs, this.#random));
  }
}
