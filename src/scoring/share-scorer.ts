import { type GlyphTaskBundleV1, verifyGlyphTaskArtifact } from "../jobs/task-artifact.ts";
import type { TaskArtifactStore } from "../mining/artifacts.ts";
import { bytesToHex, hexToBytes } from "../mining/hash.ts";
import { isRootParent, MAX_SHIFT } from "../mining/job.ts";
import type { ShareScore, ShareScorer, ShareScoringInput } from "../mining/types.ts";
import { ScorerUnavailableError } from "../mining/types.ts";
import { ANN_BYTES } from "../protocol/constants.ts";
import { canonicalTaskHash, type ScorerTaskDescriptor } from "./canonical.ts";
import {
  BPP9000_ALGORITHM,
  SCORE_MAX_BATCH,
  SCORER_SCHEMA,
  type ScoreRequest,
  type ScoreResult,
  type ScorerHttpClient,
} from "./client.ts";
import {
  ScorerInputError,
  ScorerNonceInvalidError,
  ScorerProtocolError,
  ScorerTimeoutError,
} from "./errors.ts";

const TARGET_HOURS = 8_760;
const DEADLINE_MAX_MS = 30_000;
const DEFAULT_DEADLINE_MS = 15_000;
const DEFAULT_CACHE_ENTRIES = 16;

interface CachedTask {
  bundle: GlyphTaskBundleV1;
  targets: Uint8Array;
  miningSeed: Uint8Array;
  sizeBytes: number;
}

interface PreparedScore {
  request: ScoreRequest;
  isRoot: boolean;
}

export interface HttpShareScorerOptions {
  /** Configured scorer HTTP client; the pool never scores shares in-process. */
  client: ScorerHttpClient;
  /** Verified `glyph-task-v1` bytes for a job are loaded here by content hash. */
  artifacts: TaskArtifactStore;
  /** Per-request label. Must be 1..64 UTF-8 bytes and unique per call. */
  requestId?: () => string;
  /** Remaining scoring budget sent as `deadline_ms`; clamped to 1..30000. */
  deadlineMs?: number;
  /** Number of decoded task artifacts kept for reuse; immutable by content hash. */
  cacheEntries?: number;
}

function assertUint(value: number, name: string, maximum: number): void {
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    throw new ScorerInputError(`${name} must be an integer in 0..${maximum}`);
  }
}

function assertBytes(value: Uint8Array, name: string, length: number): void {
  if (!(value instanceof Uint8Array) || value.byteLength !== length) {
    throw new ScorerInputError(`${name} must be exactly ${length} bytes`);
  }
}

function targetsToTrits(targets: string, expectedLength: number): Uint8Array {
  if (targets.length !== expectedLength) {
    throw new ScorerInputError("task artifact targets do not match 8760 + shiftLimit");
  }
  const trits = new Uint8Array(targets.length);
  for (let index = 0; index < targets.length; index += 1) {
    const code = targets.charCodeAt(index);
    if (code < 0x30 || code > 0x32) {
      throw new ScorerInputError("task artifact targets contain a non-trit character");
    }
    trits[index] = code - 0x30;
  }
  return trits;
}

/**
 * Pool share scorer over the scorer's HTTP service.
 *
 * Every share is rebuilt into the canonical `/v1/score` request from the
 * verified task artifact in the pool's own `TaskArtifactStore`; the artifact is
 * never fetched from its URL and no score is fabricated locally. Failures that
 * are not the miner's fault surface as `ScorerUnavailableError` subclasses, so
 * the gateway leaves the share unrecorded and retryable. Only a non-canonical
 * nonce is a share-level rejection.
 */
export class HttpShareScorer implements ShareScorer {
  readonly #client: ScorerHttpClient;
  readonly #artifacts: TaskArtifactStore;
  readonly #requestId: () => string;
  readonly #deadlineMs: number;
  readonly #cacheEntries: number;
  readonly #cache = new Map<string, CachedTask>();

  constructor(options: HttpShareScorerOptions) {
    this.#client = options.client;
    this.#artifacts = options.artifacts;
    this.#requestId = options.requestId ?? (() => crypto.randomUUID());
    this.#deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
    if (
      !Number.isInteger(this.#deadlineMs) ||
      this.#deadlineMs < 1 ||
      this.#deadlineMs > DEADLINE_MAX_MS
    ) {
      throw new TypeError(`deadlineMs must be an integer in 1..${DEADLINE_MAX_MS}`);
    }
    this.#cacheEntries = options.cacheEntries ?? DEFAULT_CACHE_ENTRIES;
    if (!Number.isInteger(this.#cacheEntries) || this.#cacheEntries < 1) {
      throw new TypeError("cacheEntries must be a positive integer");
    }
  }

  async scoreShare(input: ShareScoringInput): Promise<ShareScore> {
    const prepared = await this.#prepare(input);
    const result = await this.#client.score(prepared.request);
    return this.#interpret(result, prepared.isRoot);
  }

  /**
   * Batch shares without ever sharing a request identity. Items are grouped by
   * their exact `(mining_seed, task_hash)` descriptor and sent through
   * `/v1/score-batch`; each item keeps its own request id, parent ANN, nonce,
   * and result. Groups never mix different task descriptors.
   */
  async scoreShares(inputs: readonly ShareScoringInput[]): Promise<ShareScore[]> {
    if (inputs.length === 0) return [];
    const prepared = await Promise.all(inputs.map((input) => this.#prepare(input)));
    const groups = new Map<string, number[]>();
    prepared.forEach((entry, index) => {
      const hash = bytesToHex(entry.request.task.task_hash);
      const seed = bytesToHex(entry.request.task.mining_seed);
      const key = `${seed}:${hash}`;
      const existing = groups.get(key);
      if (existing) existing.push(index);
      else groups.set(key, [index]);
    });

    const results = new Array<ScoreResult | undefined>(prepared.length);
    await Promise.all(
      [...groups.values()].map(async (indices) => {
        const requests = indices.map((index) => prepared[index]?.request as ScoreRequest);
        if (requests.length === 1) {
          results[indices[0] as number] = await this.#client.score(requests[0] as ScoreRequest);
          return;
        }
        for (let start = 0; start < requests.length; start += SCORE_MAX_BATCH) {
          const slice = requests.slice(start, start + SCORE_MAX_BATCH);
          const batch = await this.#client.scoreBatch(slice);
          batch.forEach((result, position) => {
            results[indices[start + position] as number] = result;
          });
        }
      }),
    );

    return prepared.map((entry, index) => {
      const result = results[index];
      if (result === undefined) {
        throw new ScorerProtocolError("score batch did not return a result for an item");
      }
      return this.#interpret(result, entry.isRoot);
    });
  }

  async #prepare(input: ShareScoringInput): Promise<PreparedScore> {
    const { job } = input;
    assertBytes(job.seed, "job.seed", 32);
    assertBytes(job.anchor.digest, "job.anchor.digest", 32);
    assertBytes(job.parent.ann, "job.parent.ann", ANN_BYTES);
    assertBytes(input.solution, "share.solution", 32);
    assertBytes(job.task.artifactSha256, "job.task.artifactSha256", 32);
    assertUint(job.parent.shift, "job.parent.shift", MAX_SHIFT);
    if (!Number.isSafeInteger(job.epoch) || job.epoch < 0 || job.epoch > 0xffffffff) {
      throw new ScorerInputError("job.epoch must be a uint32");
    }
    if (!Number.isSafeInteger(job.task.sizeBytes) || job.task.sizeBytes <= 0) {
      throw new ScorerInputError("job.task.sizeBytes must be a positive integer");
    }
    if (typeof job.nonce.max !== "bigint" || job.nonce.max < 0n || job.nonce.max > 255n) {
      throw new ScorerInputError("provider nonceRules.kMax must be 0..255");
    }
    const maxMutations = Number(job.nonce.max);
    this.#assertCanonicalNonce(input.solution, maxMutations);

    const artifactSha = bytesToHex(job.task.artifactSha256);
    const task = await this.#loadArtifact(artifactSha, job.task.sizeBytes, input);

    if (task.bundle.epoch !== job.epoch) {
      throw new ScorerInputError("task artifact epoch does not match the job");
    }
    if (task.bundle.anchorTick !== job.anchor.tick) {
      throw new ScorerInputError("task artifact anchor tick does not match the job");
    }
    if (task.bundle.shiftLimit < 0 || task.bundle.shiftLimit > MAX_SHIFT) {
      throw new ScorerInputError("task artifact shiftLimit is outside 0..168");
    }
    if (bytesToHex(job.task.topologyHash) !== task.bundle.topologyHash) {
      throw new ScorerInputError("job topology hash does not match the task artifact");
    }
    if (bytesToHex(job.task.dataHash) !== task.bundle.dataHash) {
      throw new ScorerInputError("job data hash does not match the task artifact");
    }
    if (input.shiftLimit !== undefined && input.shiftLimit !== task.bundle.shiftLimit) {
      throw new ScorerInputError("job shiftLimit does not match the task artifact");
    }
    if (job.parent.shift > task.bundle.shiftLimit) {
      throw new ScorerInputError("parent shift exceeds the task shiftLimit");
    }

    const descriptor: ScorerTaskDescriptor = {
      task_id: `glyph-task-v1:${artifactSha}`,
      epoch: task.bundle.epoch,
      mining_seed: task.miningSeed,
      anchor_tick_digest: job.anchor.digest,
      shift_limit: task.bundle.shiftLimit,
      max_mutations: maxMutations,
      targets: task.targets,
    };
    const taskHash = canonicalTaskHash(descriptor);
    const requestId = this.#requestId();
    if (new TextEncoder().encode(requestId).byteLength > 64 || requestId.length === 0) {
      throw new ScorerInputError("scorer request id must be 1..64 UTF-8 bytes");
    }

    const request: ScoreRequest = {
      schema: SCORER_SCHEMA,
      request_id: requestId,
      algorithm: BPP9000_ALGORITHM,
      task: {
        task_id: descriptor.task_id,
        task_hash: taskHash,
        epoch: descriptor.epoch,
        mining_seed: descriptor.mining_seed,
        anchor_tick_digest: descriptor.anchor_tick_digest,
        shift_limit: descriptor.shift_limit,
        max_mutations: descriptor.max_mutations,
        targets: descriptor.targets,
      },
      parent: { ann: job.parent.ann, shift: job.parent.shift },
      public_key: job.seed,
      nonce: input.solution,
      deadline_ms: this.#deadlineMs,
    };
    return { request, isRoot: isRootParent(job.parent) };
  }

  async #loadArtifact(
    sha256: string,
    sizeBytes: number,
    input: ShareScoringInput,
  ): Promise<CachedTask> {
    const cached = this.#cache.get(sha256);
    if (cached) {
      if (cached.sizeBytes !== sizeBytes) {
        throw new ScorerInputError("task artifact size does not match the job descriptor");
      }
      this.#assertSeed(input, cached.miningSeed);
      return cached;
    }
    const stored = await this.#artifacts.get(sha256);
    if (!stored) {
      throw new ScorerInputError("task artifact is not available in the pool store");
    }
    if (stored.sha256.toLowerCase() !== sha256 || stored.content.byteLength !== sizeBytes) {
      throw new ScorerInputError("task artifact bytes do not match the job descriptor");
    }
    let bundle: GlyphTaskBundleV1;
    try {
      bundle = verifyGlyphTaskArtifact(stored.content, { sha256, sizeBytes });
    } catch {
      throw new ScorerInputError("task artifact failed SHA-256 or size verification");
    }
    const expectedTargets = TARGET_HOURS + bundle.shiftLimit;
    const targets = targetsToTrits(bundle.targets, expectedTargets);
    const miningSeed = hexToBytes(bundle.spectrumDigest);
    const entry: CachedTask = { bundle, targets, miningSeed, sizeBytes };
    this.#cache.set(sha256, entry);
    while (this.#cache.size > this.#cacheEntries) {
      const oldest = this.#cache.keys().next();
      if (oldest.done === true) break;
      this.#cache.delete(oldest.value);
    }
    this.#assertSeed(input, miningSeed);
    return entry;
  }

  #assertSeed(input: ShareScoringInput, miningSeed: Uint8Array): void {
    if (input.epochMiningSeed === undefined) return;
    if (
      input.epochMiningSeed.byteLength !== 32 ||
      !Buffer.from(input.epochMiningSeed).equals(Buffer.from(miningSeed))
    ) {
      throw new ScorerInputError("job epoch mining seed does not match the task artifact");
    }
  }

  #assertCanonicalNonce(nonce: Uint8Array, maxMutations: number): void {
    if (nonce[0] !== 1) {
      throw new ScorerNonceInvalidError("nonce algorithm byte is not bpp9000");
    }
    const changes = (nonce[1] as number) & 0x0f;
    const mode = ((nonce[1] as number) >> 4) & 0x03;
    const high = (nonce[1] as number) >> 6;
    if (changes < 1 || changes > 10) {
      throw new ScorerNonceInvalidError("nonce changes-per-step is outside 1..10");
    }
    if (mode !== 2) {
      throw new ScorerNonceInvalidError("nonce mutation mode is not wiring mode");
    }
    if (high !== 0) {
      throw new ScorerNonceInvalidError("nonce reserved bits are set");
    }
    if ((nonce[2] as number) > maxMutations) {
      throw new ScorerNonceInvalidError("nonce mutation budget exceeds the provider limit");
    }
  }

  #interpret(result: ScoreResult, isRoot: boolean): ShareScore {
    switch (result.status) {
      case "scored": {
        const parent =
          result.parentError !== undefined && result.parentShift !== undefined
            ? { score: BigInt(result.parentError), shift: result.parentShift }
            : undefined;
        if (parent === undefined && !isRoot) {
          throw new ScorerProtocolError("scorer omitted the parent rating for a depth share");
        }
        return {
          score: BigInt(result.score as number),
          shift: result.shift as number,
          ...(parent === undefined ? {} : { parent }),
        };
      }
      case "invalid_nonce":
        throw new ScorerNonceInvalidError("scorer rejected the nonce as non-canonical");
      case "invalid_task":
      case "task_hash_mismatch":
      case "invalid_ann":
      case "invalid_parent_shift":
        throw new ScorerInputError(`scorer rejected the request as ${result.status}`);
      case "invalid_request":
        throw new ScorerProtocolError("scorer rejected the request envelope");
      case "walk_timeout":
        throw new ScorerUnavailableError("scorer walk timed out");
      case "deadline_exceeded":
        throw new ScorerTimeoutError("scorer deadline exceeded");
      case "internal":
        throw new ScorerUnavailableError("scorer internal error");
      default:
        throw new ScorerProtocolError("scorer returned an unsupported status");
    }
  }
}
