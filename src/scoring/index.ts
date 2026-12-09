import type { TaskArtifactStore } from "../mining/artifacts.ts";
import { ScorerHttpClient, type ScorerHttpClientOptions } from "./client.ts";
import { HttpShareScorer, type HttpShareScorerOptions } from "./share-scorer.ts";

export {
  canonicalTaskHash,
  encodeScorerTaskDescriptor,
  type ScorerTaskDescriptor,
  validateScorerTaskDescriptor,
} from "./canonical.ts";
export {
  BPP9000_ALGORITHM,
  type FetchLike,
  parseScoreResult,
  SCORE_MAX_BATCH,
  SCORE_STATUSES,
  SCORER_MAX_BODY_BYTES,
  SCORER_SCHEMA,
  type ScoreErrorDetail,
  type ScoreRequest,
  type ScoreResult,
  type ScorerHealth,
  ScorerHttpClient,
  type ScorerHttpClientOptions,
  type ScorerReadiness,
  type ScorerTaskRequest,
  type ScoreStatus,
  type Sleep,
} from "./client.ts";
export {
  ScorerHttpError,
  ScorerInputError,
  ScorerNonceInvalidError,
  ScorerProtocolError,
  ScorerTimeoutError,
  ScorerTransportError,
} from "./errors.ts";
export { HttpShareScorer, type HttpShareScorerOptions } from "./share-scorer.ts";

export interface CreateHttpShareScorerOptions extends ScorerHttpClientOptions {
  artifacts: TaskArtifactStore;
  requestId?: () => string;
  deadlineMs?: number;
  cacheEntries?: number;
}

/** Build the production pool adapter from an explicit scorer URL and store. */
export function createHttpShareScorer(options: CreateHttpShareScorerOptions): HttpShareScorer {
  const { artifacts, requestId, deadlineMs, cacheEntries, ...clientOptions } = options;
  const client = new ScorerHttpClient(clientOptions);
  const scorerOptions: HttpShareScorerOptions = {
    client,
    artifacts,
    ...(requestId === undefined ? {} : { requestId }),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    ...(cacheEntries === undefined ? {} : { cacheEntries }),
  };
  return new HttpShareScorer(scorerOptions);
}
