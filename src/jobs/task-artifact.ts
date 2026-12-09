import type { TaskArtifactStore } from "../mining/artifacts.ts";
import { taskArtifactPath } from "../mining/artifacts.ts";
import { bytesToHex, hexToBytes, sha256, sha256Hex } from "../mining/hash.ts";

/**
 * Versioned task bundle served to miners at `artifactUrl`.
 *
 * The bundle is canonical JSON: keys are emitted in the fixed order below and
 * no timestamp or pool-local metadata is included, so identical provider task
 * data always produces identical bytes and therefore the same SHA-256. The
 * bytes are the only thing hashed; the artifact URL is derived from the
 * configured public API base and never from provider data.
 */
export const GLYPH_TASK_VERSION = "glyph-task-v1";
export const GLYPH_TASK_TARGET_HOURS = 8_760;

export interface GlyphTaskBundleInput {
  epoch: number;
  anchorTick: number;
  shiftLimit: number;
  baseHour: number;
  /** Full provider targets string (`8760 + shiftLimit` binary trits). */
  targets: string;
  /** Provider context spectrum digest (epoch scorer seed), hex. */
  spectrumDigest: string;
  /** Provider context topology hash, hex. */
  topologyHash: string;
  /** Provider context data hash, hex. */
  dataHash: string;
}

export interface GlyphTaskBundleV1 {
  version: typeof GLYPH_TASK_VERSION;
  epoch: number;
  anchorTick: number;
  shiftLimit: number;
  baseHour: number;
  targets: string;
  spectrumDigest: string;
  topologyHash: string;
  dataHash: string;
}

export interface StoredGlyphTaskArtifact {
  sha256: string;
  sizeBytes: number;
  url: string;
  bundle: GlyphTaskBundleV1;
}

export class TaskBundleInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskBundleInvalidError";
  }
}

const HEX64 = /^[0-9a-f]{64}$/;

function assertProviderHash(value: string, name: string): string {
  const normalized = value.toLowerCase();
  if (!HEX64.test(normalized)) {
    throw new TaskBundleInvalidError(`${name} must be a 32-byte hexadecimal hash`);
  }
  return normalized;
}

/** Validate the provider task data before any bytes are built or stored. */
export function validateTaskBundleInput(input: GlyphTaskBundleInput): GlyphTaskBundleV1 {
  if (!Number.isSafeInteger(input.epoch) || input.epoch < 0) {
    throw new TaskBundleInvalidError("epoch must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(input.anchorTick) || input.anchorTick < 0) {
    throw new TaskBundleInvalidError("anchorTick must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(input.shiftLimit) || input.shiftLimit < 0) {
    throw new TaskBundleInvalidError("shiftLimit must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(input.baseHour) || input.baseHour < 0) {
    throw new TaskBundleInvalidError("baseHour must be a non-negative safe integer");
  }
  if (!/^[01]*$/.test(input.targets)) {
    throw new TaskBundleInvalidError("targets must contain only 0 and 1");
  }
  if (input.targets.length !== GLYPH_TASK_TARGET_HOURS + input.shiftLimit) {
    throw new TaskBundleInvalidError(
      `targets must have ${GLYPH_TASK_TARGET_HOURS} + shiftLimit characters`,
    );
  }
  return {
    version: GLYPH_TASK_VERSION,
    epoch: input.epoch,
    anchorTick: input.anchorTick,
    shiftLimit: input.shiftLimit,
    baseHour: input.baseHour,
    targets: input.targets,
    spectrumDigest: assertProviderHash(input.spectrumDigest, "spectrumDigest"),
    topologyHash: assertProviderHash(input.topologyHash, "topologyHash"),
    dataHash: assertProviderHash(input.dataHash, "dataHash"),
  };
}

/** Canonical UTF-8 bytes. Key order is part of the format, not incidental. */
export function encodeGlyphTaskBundle(input: GlyphTaskBundleInput): Uint8Array {
  const bundle = validateTaskBundleInput(input);
  const json = JSON.stringify({
    version: bundle.version,
    epoch: bundle.epoch,
    anchorTick: bundle.anchorTick,
    shiftLimit: bundle.shiftLimit,
    baseHour: bundle.baseHour,
    targets: bundle.targets,
    spectrumDigest: bundle.spectrumDigest,
    topologyHash: bundle.topologyHash,
    dataHash: bundle.dataHash,
  });
  return new TextEncoder().encode(json);
}

export function decodeGlyphTaskBundle(bytes: Uint8Array): GlyphTaskBundleV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new TaskBundleInvalidError("task bundle is not valid UTF-8 JSON");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new TaskBundleInvalidError("task bundle must be a JSON object");
  }
  const value = parsed as Record<string, unknown>;
  if (value.version !== GLYPH_TASK_VERSION) {
    throw new TaskBundleInvalidError(`task bundle version must be ${GLYPH_TASK_VERSION}`);
  }
  if (
    typeof value.epoch !== "number" ||
    typeof value.anchorTick !== "number" ||
    typeof value.shiftLimit !== "number" ||
    typeof value.baseHour !== "number" ||
    typeof value.targets !== "string" ||
    typeof value.spectrumDigest !== "string" ||
    typeof value.topologyHash !== "string" ||
    typeof value.dataHash !== "string"
  ) {
    throw new TaskBundleInvalidError("task bundle fields are malformed");
  }
  return validateTaskBundleInput({
    epoch: value.epoch,
    anchorTick: value.anchorTick,
    shiftLimit: value.shiftLimit,
    baseHour: value.baseHour,
    targets: value.targets,
    spectrumDigest: value.spectrumDigest,
    topologyHash: value.topologyHash,
    dataHash: value.dataHash,
  });
}

/**
 * Verify bytes against their advertised SHA-256 and size. Miners run the same
 * check; the pool refuses to issue a job whose artifact fails it.
 */
export function verifyGlyphTaskArtifact(
  bytes: Uint8Array,
  expected: { sha256: string; sizeBytes: number },
): GlyphTaskBundleV1 {
  const actualSha = sha256Hex(bytes);
  if (actualSha !== expected.sha256.toLowerCase()) {
    throw new TaskBundleInvalidError(
      `task artifact SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha}`,
    );
  }
  if (bytes.byteLength !== expected.sizeBytes) {
    throw new TaskBundleInvalidError(
      `task artifact size mismatch: expected ${expected.sizeBytes}, got ${bytes.byteLength}`,
    );
  }
  return decodeGlyphTaskBundle(bytes);
}

/** Public API base plus the content-addressed artifact path. */
export function taskArtifactUrl(publicApiBaseUrl: string, sha256: string): string {
  let base: URL;
  try {
    base = new URL(publicApiBaseUrl);
  } catch {
    throw new TaskBundleInvalidError("public API base URL is invalid");
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new TaskBundleInvalidError("public API base URL must use http or https");
  }
  if (base.search.length > 0 || base.hash.length > 0) {
    throw new TaskBundleInvalidError("public API base URL must not contain a query or fragment");
  }
  const prefix = base.toString().replace(/\/+$/, "");
  return `${prefix}${taskArtifactPath(sha256.toLowerCase())}`;
}

/**
 * Encode, store, and describe a task bundle. The returned SHA-256 and size are
 * the exact values placed in the GPP/1 job descriptor; the URL is derived from
 * the configured public base, never from provider responses.
 */
export async function storeGlyphTaskArtifact(
  store: TaskArtifactStore,
  publicApiBaseUrl: string,
  input: GlyphTaskBundleInput,
): Promise<StoredGlyphTaskArtifact> {
  const bundle = validateTaskBundleInput(input);
  const bytes = encodeGlyphTaskBundle(bundle);
  const stored = await store.put(bytes);
  verifyGlyphTaskArtifact(bytes, stored);
  if (bytesToHex(sha256(bytes)) !== stored.sha256) {
    throw new TaskBundleInvalidError("stored task artifact hash does not match its bytes");
  }
  return {
    sha256: stored.sha256,
    sizeBytes: stored.sizeBytes,
    url: taskArtifactUrl(publicApiBaseUrl, stored.sha256),
    bundle,
  };
}

/** Decode a hex hash from provider context into the 32 bytes GPP/1 carries. */
export function providerHashBytes(hex: string): Uint8Array {
  return hexToBytes(assertProviderHash(hex, "provider hash"));
}
