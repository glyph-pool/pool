/** GPP/1 wire constants. The canonical text lives in the protocol repository. */
export const GPP_PROTOCOL = "GPP/1";
export const GPP_VERSION = "1.0.0";
export const GPP_MAJOR = 1;
export const GPP_MINOR = 0;
export const GPP_ENVELOPE_VERSION = 1;
export const GPP_PATH = "/gpp/v1";
export const GPP_ALIAS_PATH = "/v1/ws";

/** Absolute MessagePack envelope cap. */
export const MAX_FRAME_BYTES = 262_144;
/** Production parent ANN length: 6,144 packed + 1,024 start + 27,648 LUT trits. */
export const ANN_BYTES = 34_816;
export const MAX_CAPABILITIES = 32;
export const MAX_HEARTBEAT_INTERVAL_MS = 60_000;
export const MIN_HEARTBEAT_INTERVAL_MS = 5_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
export const DEFAULT_MAX_INFLIGHT_SHARES = 8;
export const DEFAULT_SHARE_DEADLINE_GRACE_MS = 2_000;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const RESUME_TOKEN_TTL_MS = 5 * 60_000;
export const RESUME_REPLAY_WINDOW_MS = 5 * 60_000;
export const RESUME_REPLAY_LIMIT = 1_000;
export const CLOCK_SKEW_TOLERANCE_MS = 120_000;

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const ULID_SOURCE = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SEMVER_PATTERN =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
export const STABLE_SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
export const DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,77})$/;
export const DECIMAL_FRACTION_PATTERN = /^(?:0|[1-9][0-9]{0,19})(?:\.[0-9]{1,6})?$/;
export const UINT64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
export const CAPABILITY_PATTERN = /^gpp\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CLIENT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const CLIENT_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
export const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

export const MAX_UINT64 = (1n << 64n) - 1n;

/** Baseline capabilities the pool is willing to grant in this release. */
export const POOL_CAPABILITIES = [
  "gpp/resume-1",
  "gpp/two-stage-verdict-1",
  "gpp/hashrate-1",
  "gpp/credit-1",
  "gpp/stats-1",
] as const;

export type Capability = (typeof POOL_CAPABILITIES)[number];

export const POOL_CAPABILITY_SET: Readonly<Record<string, true>> = Object.fromEntries(
  POOL_CAPABILITIES.map((capability) => [capability, true as const]),
);

export const MESSAGE_TYPES = [
  "hello",
  "welcome",
  "epoch",
  "job",
  "job_cancel",
  "difficulty",
  "share",
  "verdict",
  "hashrate",
  "credit",
  "stats",
  "ping",
  "pong",
  "error",
  "close",
] as const;

export type MessageType = (typeof MESSAGE_TYPES)[number];

export const MESSAGE_TYPE_SET: Readonly<Record<string, true>> = Object.fromEntries(
  MESSAGE_TYPES.map((type) => [type, true as const]),
);

/** Per-type envelope byte limits from spec/01-transport.md §4. */
export const MESSAGE_TYPE_LIMITS: Readonly<Record<MessageType, number>> = {
  hello: 8_192,
  welcome: 8_192,
  epoch: 4_096,
  job: 262_144,
  job_cancel: 2_048,
  difficulty: 1_024,
  share: 131_072,
  verdict: 8_192,
  hashrate: 8_192,
  credit: 2_048,
  stats: 4_096,
  ping: 256,
  pong: 256,
  error: 8_192,
  close: 1_024,
};

/** Application close codes allowed in a `close` payload. */
export const CLOSE_CODES = [
  1000, 1001, 1003, 1009, 1013, 4000, 4001, 4002, 4003, 4004, 4005, 4006, 4007, 4008, 4009, 4010,
  4011, 4012,
] as const;

export type CloseCode = (typeof CLOSE_CODES)[number];

export const CLOSE_CODE_SET: Readonly<Record<number, true>> = Object.fromEntries(
  CLOSE_CODES.map((code) => [code, true as const]),
);

/** Capability required to send each optional message. */
export const MESSAGE_CAPABILITY: Partial<Record<MessageType, Capability>> = {
  hashrate: "gpp/hashrate-1",
  credit: "gpp/credit-1",
  stats: "gpp/stats-1",
};

/** Messages that only flow pool → miner. */
export const POOL_TO_MINER_ONLY: Readonly<Partial<Record<MessageType, true>>> = {
  welcome: true,
  epoch: true,
  job: true,
  job_cancel: true,
  difficulty: true,
  verdict: true,
  credit: true,
  stats: true,
};

/** Messages that only flow miner → pool. */
export const MINER_TO_POOL_ONLY: Readonly<Partial<Record<MessageType, true>>> = {
  hello: true,
  share: true,
  hashrate: true,
};
