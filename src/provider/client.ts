import type { ZodType } from "zod";
import {
  type AntAnchor,
  type AntContext,
  type AntParentAnn,
  type AntPrediction,
  type AntRootAnn,
  type AntSubmit,
  type AntTaskData,
  type AntTree,
  type Assignments,
  antAnchorSchema,
  antContextSchema,
  antParentAnnSchema,
  antRootAnnSchema,
  antSubmitSchema,
  antTaskDataSchema,
  antTreeSchema,
  assignmentsSchema,
  type Balance,
  balanceSchema,
  type Claim,
  type ClaimInput,
  type ComputorsMine,
  claimInputSchema,
  claimSchema,
  computorsMineSchema,
  type IdsBatchDetail,
  type IdsBatches,
  idsBatchDetailSchema,
  idsBatchesSchema,
  type MetricAttestation,
  metricAttestationSchema,
  type PredictionIdentities,
  type PredictionIdentity,
  predictionIdentitiesSchema,
  predictionIdentitySchema,
  predictionSchema,
  type Release,
  type ReleaseInput,
  type RigAlert,
  type RigAlertInput,
  type RigErrors,
  type RigWhoami,
  releaseInputSchema,
  releaseSchema,
  rigAlertInputSchema,
  rigAlertSchema,
  rigErrorsSchema,
  rigWhoamiSchema,
  type ServiceStatus,
  type SolutionLookup,
  type SolutionReceipt,
  type SolutionVerdict,
  serviceStatusSchema,
  solutionDedupIdSchema,
  solutionLookupInputSchema,
  solutionLookupSchema,
  solutionReceiptSchema,
  solutionVerdictSchema,
  type Tenant,
  tenantSchema,
} from "./contracts.ts";
import {
  ProviderConfigurationError,
  ProviderOperationNotAllowed,
  ProviderProtocol,
  ProviderValidation,
} from "./errors.ts";
import { defaultSleep, type FetchLike, type Sleep } from "./http.ts";
import { idempotencyKey, submissionIdempotencyKey } from "./idempotency.ts";
import { AntEventStream, type AntEventsOptions } from "./sse.ts";
import {
  type ConditionalResponse,
  type JsonRequestOptions,
  ProviderTransport,
  type QueryValue,
  type RequestMetadata,
} from "./transport.ts";

export interface ProviderClientOptions {
  baseUrl: string;
  token: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  sseRetryMs?: number;
  maxJsonBytes?: number;
  random?: () => number;
  sleep?: Sleep;
  now?: () => number;
  /** Claim/release are operator actions; they stay disabled unless this is true. */
  allowIdentityMutations?: boolean;
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  requestId?: string;
}

export interface ConditionalCallOptions extends CallOptions {
  etag?: string;
}

export interface AnchorOptions extends CallOptions {
  tick?: number;
}

export interface TreeOptions extends ConditionalCallOptions {
  cursor?: number;
}

export interface PredictionIdentitiesOptions extends CallOptions {
  answers?: boolean;
}

export interface SubmissionOptions extends CallOptions {
  /**
   * Deterministic key derived from the immutable submit payload. The GPP/1
   * share id is never the provider key; when omitted the client derives it from
   * the validated payload, so a retry always reuses one logical submission.
   */
  idempotencyKey?: string;
}

export interface LookupOptions extends CallOptions {
  withPostedBy?: boolean;
  withPublishing?: boolean;
}

export interface SolutionOptions extends CallOptions {
  withPublishing?: boolean;
}

export interface AlertOptions extends CallOptions {
  idempotencyKey?: string;
}

interface CommonRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  requestId?: string;
}

function commonRequestOptions(options?: CallOptions): CommonRequestOptions {
  const result: CommonRequestOptions = {};
  if (options?.signal !== undefined) result.signal = options.signal;
  if (options?.timeoutMs !== undefined) result.timeoutMs = options.timeoutMs;
  if (options?.maxAttempts !== undefined) result.maxAttempts = options.maxAttempts;
  if (options?.requestId !== undefined) result.requestId = options.requestId;
  return result;
}

function validationMessages(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

function validateInput<T>(schema: ZodType<T>, value: unknown, operation: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ProviderValidation(
      `Invalid ${operation} payload (${validationMessages(parsed.error)})`,
    );
  }
  return parsed.data;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProviderValidation(`${name} must be a non-negative integer`);
  }
  return value;
}

function identityPath(identity: string): string {
  if (identity.length !== 60) {
    throw new ProviderValidation("identity must be exactly 60 characters");
  }
  return encodeURIComponent(identity);
}

function dedupIdPath(dedupId: string): string {
  const parsed = solutionDedupIdSchema.safeParse(dedupId);
  if (!parsed.success) {
    throw new ProviderValidation("dedupId must be a 1..128 character provider reference");
  }
  return encodeURIComponent(parsed.data);
}

/**
 * A caller-supplied idempotency key must be a usable header value. Without this
 * check an empty or multi-line value would surface as a retried `Headers.set`
 * TypeError instead of a local validation error.
 */
function headerIdempotencyKey(value: string | undefined, fallback: string): string {
  if (value === undefined) {
    return fallback;
  }
  if (value.trim().length === 0 || value.length > 256 || /[\r\n]/.test(value)) {
    throw new ProviderValidation("idempotencyKey must be a non-empty single-line value");
  }
  return value;
}

export class ProviderClient {
  readonly #transport: ProviderTransport;
  readonly #events: AntEventStream;
  readonly #allowIdentityMutations: boolean;

  constructor(options: ProviderClientOptions) {
    const timeoutMs = options.timeoutMs ?? 10_000;
    const maxAttempts = options.maxAttempts ?? 6;
    const retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
    const retryMaxDelayMs = options.retryMaxDelayMs ?? 30_000;
    const sseRetryMs = options.sseRetryMs ?? 2_000;
    const maxJsonBytes = options.maxJsonBytes ?? 2 * 1024 * 1024;
    if (sseRetryMs < 0) {
      throw new ProviderConfigurationError("Provider SSE retry delay must not be negative");
    }
    const random = options.random ?? Math.random;
    const sleep = options.sleep ?? defaultSleep;
    this.#allowIdentityMutations = options.allowIdentityMutations === true;
    this.#transport = new ProviderTransport({
      baseUrl: options.baseUrl,
      token: options.token,
      fetch: options.fetch ?? globalThis.fetch,
      timeoutMs,
      maxAttempts,
      retryBaseDelayMs,
      retryMaxDelayMs,
      maxJsonBytes,
      random,
      sleep,
      now: options.now ?? Date.now,
    });
    this.#events = new AntEventStream(this.#transport, {
      retryMs: sseRetryMs,
      maxRetryMs: 30_000,
      random,
      sleep,
    });
  }

  async #conditional<T>(
    operation: string,
    path: string,
    schema: ZodType<T>,
    options?: ConditionalCallOptions,
    query?: Record<string, QueryValue>,
  ): Promise<ConditionalResponse<T>> {
    const request: JsonRequestOptions<T> = {
      operation,
      path,
      schema,
      ...commonRequestOptions(options),
    };
    if (options?.etag !== undefined) request.etag = options.etag;
    if (query !== undefined) request.query = query;
    return await this.#transport.json(request);
  }

  async #get<T>(
    operation: string,
    path: string,
    schema: ZodType<T>,
    options?: CallOptions,
    query?: Record<string, QueryValue>,
  ): Promise<T> {
    const result = await this.#conditional(operation, path, schema, options, query);
    if (result.notModified) {
      throw new ProviderProtocol(
        `Provider ${operation} returned 304 without a conditional request`,
        {
          requestId: result.requestId,
        },
      );
    }
    return result.data;
  }

  async #send<T>(
    operation: string,
    path: string,
    schema: ZodType<T>,
    body: unknown,
    options?: CallOptions & { idempotencyKey?: string },
  ): Promise<T> {
    const request: JsonRequestOptions<T> = {
      operation,
      path,
      schema,
      method: "POST",
      body,
      ...commonRequestOptions(options),
    };
    if (options?.idempotencyKey !== undefined) request.idempotencyKey = options.idempotencyKey;
    const result = await this.#transport.json(request);
    if (result.notModified) {
      throw new ProviderProtocol(`Provider ${operation} returned 304`, {
        requestId: result.requestId,
      });
    }
    return result.data;
  }

  async #postVoid(
    operation: string,
    path: string,
    body: unknown,
    options?: CallOptions & { idempotencyKey?: string },
  ): Promise<RequestMetadata> {
    const request = {
      operation,
      path,
      method: "POST" as const,
      body,
      ...commonRequestOptions(options),
      ...(options?.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    };
    return await this.#transport.void(request);
  }

  async status(options?: CallOptions): Promise<ServiceStatus> {
    return this.#get("status", "/v1/status", serviceStatusSchema, options);
  }

  async tenant(options?: CallOptions): Promise<Tenant> {
    return this.#get("tenant", "/v1/tenant", tenantSchema, options);
  }

  async computorsMine(options?: CallOptions): Promise<ComputorsMine> {
    return this.#get("computors.mine", "/computors/mine", computorsMineSchema, options);
  }

  async assignments(options?: ConditionalCallOptions): Promise<ConditionalResponse<Assignments>> {
    return this.#conditional(
      "assignments.list",
      "/v1/pool/assignments",
      assignmentsSchema,
      options,
    );
  }

  async context(options?: ConditionalCallOptions): Promise<ConditionalResponse<AntContext>> {
    return this.#conditional("ant.context", "/v1/ant/context", antContextSchema, options);
  }

  async anchor(options?: AnchorOptions): Promise<AntAnchor> {
    const query =
      options?.tick !== undefined ? { tick: nonNegativeInteger(options.tick, "anchor tick") } : {};
    return this.#get("ant.anchor", "/v1/ant/anchor", antAnchorSchema, options, query);
  }

  async taskData(anchorTick: number, options?: CallOptions): Promise<AntTaskData> {
    return this.#get("ant.task-data", "/v1/ant/task-data", antTaskDataSchema, options, {
      anchorTick: nonNegativeInteger(anchorTick, "anchorTick"),
    });
  }

  async rootAnn(identity: string, options?: CallOptions): Promise<AntRootAnn> {
    return this.#get(
      "ant.roots",
      `/v1/ant/roots/${identityPath(identity)}/ann`,
      antRootAnnSchema,
      options,
    );
  }

  async parentAnn(tick: number, index: number, options?: CallOptions): Promise<AntParentAnn> {
    return this.#get(
      "ant.parents",
      `/v1/ant/parents/${nonNegativeInteger(tick, "tick")}/${nonNegativeInteger(index, "index")}/ann`,
      antParentAnnSchema,
      options,
    );
  }

  async tree(identity: string, options?: TreeOptions): Promise<ConditionalResponse<AntTree>> {
    const query =
      options?.cursor !== undefined
        ? { cursor: nonNegativeInteger(options.cursor, "tree cursor") }
        : undefined;
    return this.#conditional(
      "ant.tree",
      `/v1/ant/tree/${identityPath(identity)}`,
      antTreeSchema,
      options,
      query,
    );
  }

  async prediction(options?: CallOptions): Promise<AntPrediction> {
    return this.#get("ant.prediction", "/v1/ant/prediction", predictionSchema, options);
  }

  async predictionIdentities(options?: PredictionIdentitiesOptions): Promise<PredictionIdentities> {
    const query = options?.answers !== undefined ? { answers: options.answers } : undefined;
    return this.#get(
      "ant.prediction.identities",
      "/v1/ant/prediction/identities",
      predictionIdentitiesSchema,
      options,
      query,
    );
  }

  async predictionIdentity(identity: string, options?: CallOptions): Promise<PredictionIdentity> {
    return this.#get(
      "ant.prediction.identity",
      `/v1/ant/prediction/identities/${identityPath(identity)}`,
      predictionIdentitySchema,
      options,
    );
  }

  async idBatches(options?: CallOptions): Promise<IdsBatches> {
    return this.#get("ids.batches", "/v1/ids/batches", idsBatchesSchema, options);
  }

  async idBatch(label: string, options?: CallOptions): Promise<IdsBatchDetail> {
    if (label.length === 0) {
      throw new ProviderValidation("id batch label must not be empty");
    }
    return this.#get(
      "ids.batch",
      `/v1/ids/batches/${encodeURIComponent(label)}`,
      idsBatchDetailSchema,
      options,
    );
  }

  async balance(identity: string, options?: CallOptions): Promise<Balance> {
    return this.#get(
      "ant.balance",
      `/v1/ant/balance/${identityPath(identity)}`,
      balanceSchema,
      options,
    );
  }

  async submitSolution(input: AntSubmit, options?: SubmissionOptions): Promise<SolutionVerdict> {
    const payload = validateInput(antSubmitSchema, input, "ant.solutions.submit");
    const key = headerIdempotencyKey(options?.idempotencyKey, submissionIdempotencyKey(payload));
    return this.#send(
      "ant.solutions.submit",
      "/v1/ant/solutions",
      solutionVerdictSchema,
      payload,
      options ? { ...options, idempotencyKey: key } : { idempotencyKey: key },
    );
  }

  async lookupSolutions(dedupIds: string[], options?: LookupOptions): Promise<SolutionLookup> {
    const input: Record<string, unknown> = { dedupIds };
    if (options?.withPostedBy !== undefined) input.withPostedBy = options.withPostedBy;
    if (options?.withPublishing !== undefined) input.withPublishing = options.withPublishing;
    const payload = validateInput(solutionLookupInputSchema, input, "ant.solutions.lookup");
    return this.#send(
      "ant.solutions.lookup",
      "/v1/ant/solutions/lookup",
      solutionLookupSchema,
      payload,
      options
        ? { ...options, idempotencyKey: idempotencyKey("lookup", payload) }
        : { idempotencyKey: idempotencyKey("lookup", payload) },
    );
  }

  async getSolution(dedupId: string, options?: SolutionOptions): Promise<SolutionReceipt> {
    const query =
      options?.withPublishing !== undefined
        ? { withPublishing: options.withPublishing }
        : undefined;
    return this.#get(
      "ant.solutions.get",
      `/v1/ant/solutions/${dedupIdPath(dedupId)}`,
      solutionReceiptSchema,
      options,
      query,
    );
  }

  async postAttestation(input: MetricAttestation, options?: CallOptions): Promise<RequestMetadata> {
    const payload = validateInput(metricAttestationSchema, input, "metrics.attestations");
    return this.#postVoid("metrics.attestations", "/v1/metrics/attestations", payload, {
      ...options,
      idempotencyKey: idempotencyKey("attestation", payload),
    });
  }

  async rigAlert(input: RigAlertInput, options?: AlertOptions): Promise<RigAlert> {
    const payload = validateInput(rigAlertInputSchema, input, "rigs.alerts");
    const key = headerIdempotencyKey(options?.idempotencyKey, idempotencyKey("alert", payload));
    return this.#send(
      "rigs.alerts",
      "/v1/rigs/alerts",
      rigAlertSchema,
      payload,
      options ? { ...options, idempotencyKey: key } : { idempotencyKey: key },
    );
  }

  async rigErrors(options?: CallOptions & { kind?: string }): Promise<RigErrors> {
    const query =
      options?.kind !== undefined && options.kind.length > 0 ? { kind: options.kind } : undefined;
    return this.#get("rigs.errors", "/v1/rigs/errors", rigErrorsSchema, options, query);
  }

  async rigWhoami(options?: CallOptions): Promise<RigWhoami> {
    return this.#get("rigs.whoami", "/v1/rigs/whoami", rigWhoamiSchema, options);
  }

  async claimComputors(input: ClaimInput, options?: CallOptions): Promise<Claim> {
    if (!this.#allowIdentityMutations) {
      throw new ProviderOperationNotAllowed(
        "Identity claim is an explicit operator action; enable allowIdentityMutations",
      );
    }
    const payload = validateInput(claimInputSchema, input, "computors.claim");
    return this.#send("computors.claim", "/computors/claim", claimSchema, payload, {
      ...options,
      idempotencyKey: idempotencyKey("claim", payload),
    });
  }

  async releaseComputors(input: ReleaseInput, options?: CallOptions): Promise<Release> {
    if (!this.#allowIdentityMutations) {
      throw new ProviderOperationNotAllowed(
        "Identity release is an explicit operator action; enable allowIdentityMutations",
      );
    }
    const payload = validateInput(releaseInputSchema, input, "computors.release");
    return this.#send("computors.release", "/computors/release", releaseSchema, payload, {
      ...options,
      idempotencyKey: idempotencyKey("release", payload),
    });
  }

  async antEvents(options?: AntEventsOptions): Promise<void> {
    await this.#events.run(options);
  }
}

export function createProviderClient(options: ProviderClientOptions): ProviderClient {
  return new ProviderClient(options);
}
