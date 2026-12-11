import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { env, isProduction } from "../config.ts";
import { type AccountingMode, setMode } from "../ledger/service.ts";
import {
  type DecodedMessage,
  decodeMessage,
  type Envelope,
  encodeMessage,
} from "../protocol/codec.ts";
import {
  CLOCK_SKEW_TOLERANCE_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_MAX_INFLIGHT_SHARES,
  DEFAULT_SHARE_DEADLINE_GRACE_MS,
  GPP_MINOR,
  GPP_VERSION,
  HANDSHAKE_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  type MessageType,
  POOL_CAPABILITY_SET,
  RESUME_REPLAY_LIMIT,
  RESUME_REPLAY_WINDOW_MS,
  SEMVER_PATTERN,
} from "../protocol/constants.ts";
import {
  ERROR_META,
  type ErrorDetails,
  GppError,
  type GppErrorCode,
  isGppError,
} from "../protocol/errors.ts";
import { ulid } from "../protocol/ids.ts";
import type {
  ClosePayload,
  ErrorPayload,
  HashrateDevice,
  MinerDetailsPayload,
  PayloadByType,
  PongPayload,
  SharePayload,
  VerdictPayload,
} from "../protocol/messages.ts";
import { authenticateRigToken, type RigIdentity } from "../rigs/index.ts";
import {
  type AdmissionDecision,
  createHandshakeAdmission,
  type HandshakeAdmission,
} from "./admission.ts";
import { bytesToHex, sha256, sha256Hex } from "./hash.ts";
import {
  assertServableJob,
  evaluateShareRating,
  isRootParent,
  MAX_SHIFT,
  miningJobToPayload,
} from "./job.ts";
import { type ResumeClientBinding, ResumeTokenStore } from "./resume.ts";
import { resolveBannedRigOwner } from "./rig-access.ts";
import {
  type FinalVerdictRecord,
  type MiningStore,
  miningStore,
  type RecordShareVerdict,
  type StoredShare,
  type StoredVerdict,
  type VerdictCursor,
} from "./store.ts";
import {
  EmptyJobSource,
  type EpochState,
  type JobSnapshot,
  type JobSource,
  type MiningDifficulty,
  ScorerUnavailableError,
  ShareInvalidError,
  type ShareScorer,
  UnavailableShareScorer,
} from "./types.ts";

export interface HeartbeatConfig {
  intervalMs: number;
  timeoutMs: number;
}

/** Per-session message budgets from spec/06-security.md §8. */
export interface SessionBudgetOptions {
  /** Shares admitted per 60 s before RATE_LIMITED. */
  sharePerMinute?: number;
  /** Over-limit share messages tolerated in the window before close 4005. */
  shareAbuseStrikes?: number;
  /** Hashrate telemetry messages admitted per second. */
  hashratePerSecond?: number;
  /** Application pings admitted per second. Only admitted pings get a pong. */
  pingPerSecond?: number;
  /** Unknown envelope types tolerated per 60 s before close 4004. */
  unknownTypesPerMinute?: number;
  /** Decode-level malformed frames tolerated per connection before close 4004. */
  malformedFrames?: number;
}

/**
 * Rig identity resolved by the credential verifier. `forbidden` marks a valid
 * credential whose owner may not mine (banned or otherwise disabled), which is
 * `AUTH_FORBIDDEN`/4001 rather than an indistinguishable invalid token.
 */
export interface GatewayRigIdentity extends RigIdentity {
  forbidden?: boolean;
}

export interface AccountingModeUpdate {
  userId: string;
  rigId: string;
  mode: AccountingMode;
  requestId: string;
}

/**
 * Persist a miner-chosen mode for the authenticated rig.
 *
 * The rig identity comes from the credential, so the write is never able to
 * target another user's rig. `setMode` appends the ledger audit event.
 */
async function recordRigAccountingMode(input: AccountingModeUpdate): Promise<void> {
  await setMode(
    { subjectType: "rig", subjectId: input.rigId, mode: input.mode },
    { type: "user", id: input.userId, requestId: input.requestId },
  );
}

export interface MiningGatewayOptions {
  jobSource: JobSource;
  scorer?: ShareScorer;
  store?: MiningStore;
  authenticate?: (token: string) => Promise<GatewayRigIdentity | null>;
  /** Overrides durable mode recording; defaults to the ledger service. */
  recordAccountingMode?: (input: AccountingModeUpdate) => Promise<void>;
  resumeTokens?: ResumeTokenStore;
  heartbeat?: HeartbeatConfig;
  handshakeTimeoutMs?: number;
  allowedOrigins?: string[];
  maxInflightShares?: number;
  shareDeadlineGraceMs?: number;
  /** Pre-upgrade shared admission control; defaults to Redis or a local window. */
  admission?: HandshakeAdmission;
  /** Per-session message budgets; defaults follow protocol/06-security.md §8. */
  sessionBudgets?: SessionBudgetOptions;
  /** Cadence for pushing provider snapshot changes to live sessions; 0 disables it. */
  refreshIntervalMs?: number;
  now?: () => number;
}

interface SessionState {
  ws: ServerWebSocket<GppSocketData> | null;
  phase: "awaiting_hello" | "authenticating" | "ready" | "closed";
  userId: string | null;
  rigId: string | null;
  lane: number;
  sessionId: string | null;
  negotiatedVersion: string | null;
  capabilities: Set<string>;
  clientIdentity: { name: string; platform: string; version: string } | null;
  lastHashrate: {
    sampledAt: number;
    windowMs: number;
    hashesPerSecond: string;
    devices: readonly HashrateDevice[];
    details: MinerDetailsPayload | null;
    backend: string | null;
    threads: number | null;
    jobId: string | null;
    shares: { submitted: number; accepted: number; rejected: number } | null;
    state: string | null;
    errorCode: string | null;
    errorMessage: string | null;
  } | null;
  epoch: EpochState | null;
  difficulty: MiningDifficulty | null;
  epochMiningSeed: Uint8Array | null;
  /** Provider task-data shift limit for the current snapshot. */
  shiftLimit: number | null;
  currentJobId: string | null;
  /** Deadline and epoch of the job currently served to this session. */
  currentJobDeadline: number | null;
  currentJobEpoch: number | null;
  /** Last job retired with `job_cancel`; shares for it map to the cancel reason. */
  cancelledJobId: string | null;
  cancelledJobReason: "replaced" | "expired" | "epoch_closed" | "draining" | null;
  /** Resume token issued for this session; its TTL starts when the socket closes. */
  resumeToken: string | null;
  /** Set while a snapshot push owns this session's provider state. */
  snapshotInFlight: boolean;
  pendingShares: Set<string>;
  /** First attempt per in-flight `shareId`; retransmissions coalesce on it. */
  inflightShares: Map<string, Promise<void>>;
  /** Fixed-window counters for share, hashrate, ping and unknown-type budgets. */
  shareWindow: { startedAt: number; count: number };
  hashrateWindow: { startedAt: number; count: number };
  pingWindow: { startedAt: number; count: number };
  unknownTypeWindow: { startedAt: number; count: number };
  shareRateStrikes: number;
  backpressureStrikes: number;
  malformedFrames: number;
  /** Keyset position for provider-final verdicts already pushed to this socket. */
  finalVerdictCursor: VerdictCursor;
  finalVerdictKeys: Set<string>;
  finalVerdictInFlight: boolean;
  lastSeenAt: number;
  lastTelemetryState: string | null;
  lastTelemetryError: string | null;
  lastTelemetryLogAt: number;
  pingNonce: number;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  timeoutTimer: ReturnType<typeof setInterval> | null;
}

export interface GppSocketData {
  state: SessionState;
}

/** In-memory gateway counters for runtime metrics; never includes identities or bytes. */
export interface MiningGatewayStats {
  /** Authenticated sessions that completed the handshake. */
  sessions: number;
  /** Share messages admitted to processing since this gateway was created. */
  sharesReceived: number;
  /** Share requests currently in flight across sessions. */
  pendingShares: number;
  /** Shares rejected with BACKPRESSURE since this gateway was created. */
  backpressureEvents: number;
}

export interface MiningGateway {
  websocket: WebSocketHandler<GppSocketData>;
  handleUpgrade(request: Request, server: Server<GppSocketData>): Promise<Response | undefined>;
  /** Pushes current provider state to every ready session (the refresh timer calls this). */
  refreshSessions(): Promise<void>;
  /** Bounded durable poll for provider-final verdicts not yet pushed. */
  pollFinalVerdicts(): Promise<void>;
  /**
   * Terminates live sessions for a now-banned/disabled account with
   * `AUTH_FORBIDDEN`/4001. Hook the ban action (better-auth admin ban or its
   * database update) to this method; it returns the number of closed sockets.
   * The in-process registry is authoritative for the shipped single instance.
   */
  closeUser(userId: string): number;
  /**
   * Terminates live sessions authenticated with a now-revoked or rotated rig
   * with `AUTH_INVALID`/4001. Hook the rig revoke and rotate actions to this
   * method; it returns the number of closed sockets.
   */
  closeRig(rigId: string): number;
  /** Read-only in-memory counters; no database or provider I/O. */
  stats(): MiningGatewayStats;
  closeAll(): void;
}

/**
 * Gateways with at least one live connection. HTTP surfaces (admin ban, rig
 * revoke/rotate) use this process-local registry to invalidate sessions without
 * holding the runtime handle; the shipped deployment runs one gateway and the
 * registry is authoritative for it. Entry is removed once the last socket goes.
 */
const liveGateways = new Set<MiningGateway>();

/** Close every live session of `userId` across mounted gateways. */
export function invalidateUserSessions(userId: string): number {
  let closed = 0;
  for (const gateway of [...liveGateways]) {
    closed += gateway.closeUser(userId);
  }
  return closed;
}

/** Close every live session authenticated with `rigId` across mounted gateways. */
export function invalidateRigSessions(rigId: string): number {
  let closed = 0;
  for (const gateway of [...liveGateways]) {
    closed += gateway.closeRig(rigId);
  }
  return closed;
}

export function isMiningPath(pathname: string): boolean {
  return pathname === "/gpp/v1" || pathname === "/v1/ws";
}

/**
 * Client address for admission. Cloudflare overwrites `cf-connecting-ip` at
 * the edge; without a trusted address, production shares one fail-closed
 * bucket instead of trusting a spoofable header (matching app.ts).
 */
function admissionIp(request: Request): string {
  const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
  if (cloudflare) return cloudflare;
  return isProduction ? "unknown" : "local";
}

function log(event: string, fields: Record<string, string | number | boolean>): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

function logError(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "error", event, ...fields }));
}

function closeReason(message: string): string {
  const trimmed = message.trim();
  return (trimmed.length > 0 ? trimmed : "protocol error").slice(0, 123);
}

/** Push provider changes to live sessions well inside the provider job TTL. */
const DEFAULT_SESSION_REFRESH_MS = 15_000;
const MIN_SESSION_REFRESH_MS = 1_000;
const MAX_SESSION_REFRESH_MS = 300_000;

/** Provider-final verdict poll bounds: a slow poll never becomes a backlog. */
const FINAL_VERDICT_POLL_LIMIT = 100;
const FINAL_VERDICT_KEY_LIMIT = 4_096;
/** Smallest UUIDv7-shaped value; keyset cursor baseline for `verdict.id`. */
const FINAL_VERDICT_ZERO_ID = "00000000-0000-0000-0000-000000000000";
/** Overlap past the handshake boundary so app/DB clock skew cannot drop a final. */
const FINAL_VERDICT_CURSOR_OVERLAP_MS = 1_000;
/** Close 4011 rather than let a slow socket grow an unbounded send queue. */
const OUTBOUND_HIGH_WATER_BYTES = 1_048_576;

interface SessionBudgets {
  share: AdmissionRule;
  shareAbuseStrikes: number;
  hashrate: AdmissionRule;
  ping: AdmissionRule;
  unknownType: AdmissionRule;
  malformedFrames: number;
}

interface AdmissionRule {
  limit: number;
  windowMs: number;
}

function normalizeBudgets(options: SessionBudgetOptions | undefined): SessionBudgets {
  return {
    share: {
      limit: boundedInteger(options?.sharePerMinute, 120, 1, 100_000),
      windowMs: 60_000,
    },
    shareAbuseStrikes: boundedInteger(options?.shareAbuseStrikes, 3, 1, 100),
    hashrate: {
      limit: boundedInteger(options?.hashratePerSecond, 1, 1, 1_000),
      windowMs: 1_000,
    },
    ping: {
      limit: boundedInteger(options?.pingPerSecond, 1, 1, 1_000),
      windowMs: 1_000,
    },
    unknownType: {
      limit: boundedInteger(options?.unknownTypesPerMinute, 10, 0, 100_000),
      windowMs: 60_000,
    },
    malformedFrames: boundedInteger(options?.malformedFrames, 3, 1, 100),
  };
}

function createState(now: () => number): SessionState {
  return {
    ws: null,
    phase: "awaiting_hello",
    userId: null,
    rigId: null,
    lane: 0,
    sessionId: null,
    negotiatedVersion: null,
    capabilities: new Set<string>(),
    clientIdentity: null,
    lastHashrate: null,
    epoch: null,
    difficulty: null,
    epochMiningSeed: null,
    shiftLimit: null,
    currentJobId: null,
    currentJobDeadline: null,
    currentJobEpoch: null,
    cancelledJobId: null,
    cancelledJobReason: null,
    resumeToken: null,
    snapshotInFlight: false,
    pendingShares: new Set<string>(),
    inflightShares: new Map<string, Promise<void>>(),
    shareWindow: { startedAt: now(), count: 0 },
    hashrateWindow: { startedAt: now(), count: 0 },
    pingWindow: { startedAt: now(), count: 0 },
    unknownTypeWindow: { startedAt: now(), count: 0 },
    shareRateStrikes: 0,
    backpressureStrikes: 0,
    malformedFrames: 0,
    finalVerdictCursor: { createdAt: new Date(now()), id: FINAL_VERDICT_ZERO_ID },
    finalVerdictKeys: new Set<string>(),
    finalVerdictInFlight: false,
    lastSeenAt: now(),
    lastTelemetryState: null,
    lastTelemetryError: null,
    lastTelemetryLogAt: 0,
    pingNonce: 0,
    handshakeTimer: null,
    heartbeatTimer: null,
    timeoutTimer: null,
  };
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved =
    typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(maximum, Math.max(minimum, resolved));
}

/** Keeps `welcome.heartbeat` inside the schema bounds even with a bad option. */
function normalizeHeartbeat(config: HeartbeatConfig | undefined): HeartbeatConfig {
  const intervalMs = boundedInteger(
    config?.intervalMs,
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    5_000,
    60_000,
  );
  const timeoutMs = boundedInteger(
    config?.timeoutMs,
    DEFAULT_HEARTBEAT_TIMEOUT_MS,
    10_000,
    180_000,
  );
  return { intervalMs, timeoutMs: Math.max(timeoutMs, intervalMs * 2) };
}

/** 0 disables the provider refresh timer; other values are kept in a safe range. */
function normalizeRefreshInterval(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SESSION_REFRESH_MS;
  if (!Number.isFinite(value)) {
    throw new TypeError("refreshIntervalMs must be a finite number");
  }
  if (value <= 0) return 0;
  return Math.min(MAX_SESSION_REFRESH_MS, Math.max(MIN_SESSION_REFRESH_MS, Math.round(value)));
}

/** Scorer contract: an unsigned error count, never a float, string, or negative. */
function requireScore(value: unknown, label: string): bigint {
  if (typeof value !== "bigint") {
    throw new ShareInvalidError(`scorer returned a non-integer ${label}`);
  }
  if (value < 0n) {
    throw new ShareInvalidError(`scorer returned a negative ${label}`);
  }
  return value;
}

/** Default verifier: admit valid credentials, attribute a banned owner for 4001. */
async function resolveGatewayIdentity(token: string): Promise<GatewayRigIdentity | null> {
  const identity = await authenticateRigToken(token);
  if (identity !== null) return identity;
  const banned = await resolveBannedRigOwner(token);
  return banned === null ? null : { ...banned, forbidden: true };
}

/** Gateway with no provider/scorer wiring: sessions work, but no job or share is fabricated. */
export function createDefaultMiningGateway(
  options: Omit<MiningGatewayOptions, "jobSource" | "scorer"> = {},
): MiningGateway {
  return createMiningGateway({
    ...options,
    jobSource: new EmptyJobSource(),
    scorer: new UnavailableShareScorer(),
  });
}

export function createMiningGateway(options: MiningGatewayOptions): MiningGateway {
  const store = options.store ?? miningStore;
  const scorer = options.scorer ?? new UnavailableShareScorer();
  const authenticate = options.authenticate ?? resolveGatewayIdentity;
  const recordAccountingMode = options.recordAccountingMode ?? recordRigAccountingMode;
  const resumeTokens = options.resumeTokens ?? new ResumeTokenStore(options.now);
  const now = options.now ?? Date.now;
  const handshakeTimeoutMs = boundedInteger(
    options.handshakeTimeoutMs,
    HANDSHAKE_TIMEOUT_MS,
    1_000,
    120_000,
  );
  const maxInflightShares = boundedInteger(
    options.maxInflightShares,
    DEFAULT_MAX_INFLIGHT_SHARES,
    1,
    64,
  );
  const shareDeadlineGraceMs = boundedInteger(
    options.shareDeadlineGraceMs,
    DEFAULT_SHARE_DEADLINE_GRACE_MS,
    0,
    30_000,
  );
  const heartbeat: HeartbeatConfig = normalizeHeartbeat(options.heartbeat);
  const refreshIntervalMs = normalizeRefreshInterval(options.refreshIntervalMs);
  const admission = options.admission ?? createHandshakeAdmission();
  const budgets = normalizeBudgets(options.sessionBudgets);
  const allowedOrigins = options.allowedOrigins ?? [env.WEB_ORIGIN, env.BETTER_AUTH_URL];
  const liveByUser = new Map<string, SessionState>();
  // Keep recently reported devices across session/lane reconnects. Without
  // this, a rolling miner update makes the dashboard grow its GPU list one
  // lane at a time as each new socket sends its first hashrate frame.
  const retainedDevices = new Map<
    string,
    Map<string, { device: NonNullable<HashratePayload["devices"]>[number]; at: number }>
  >();
  const connections = new Set<SessionState>();
  let api: MiningGateway | null = null;
  let refreshing = false;
  let sharesReceived = 0;
  let backpressureEvents = 0;

  /** Register only while a session is live; an idle gateway is never retained. */
  function rememberGateway(): void {
    if (api !== null) liveGateways.add(api);
  }

  function forgetGatewayIfIdle(): void {
    if (api !== null && connections.size === 0) liveGateways.delete(api);
  }

  function sendEnvelope<T extends MessageType>(
    state: SessionState,
    type: T,
    payload: PayloadByType[T],
  ): void {
    const ws = state.ws;
    if (!ws || state.phase === "closed") return;
    if (ws.getBufferedAmount() > OUTBOUND_HIGH_WATER_BYTES) {
      // A verdict must never be dropped silently; the miner reconnects and
      // replays instead of the pool growing an unbounded queue.
      markClosed(state, 4011, "outbound queue is full");
      return;
    }
    const ts = now();
    const envelope = { v: 1, type, id: ulid(ts), ts, payload } as Envelope;
    try {
      ws.sendBinary(encodeMessage(envelope));
    } catch (error) {
      logError("gpp_send_failed", {
        type,
        sessionId: state.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function sendErrorPayload(state: SessionState, payload: ErrorPayload): void {
    sendEnvelope(state, "error", payload);
  }

  function sendGppError(state: SessionState, error: GppError): void {
    const payload: ErrorPayload = {
      code: error.code,
      message: error.message.slice(0, 512) || error.code,
      retryable: error.retryable,
      ...(error.ref === undefined ? {} : { ref: error.ref }),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      ...(error.details === undefined ? {} : { details: { ...error.details } }),
    };
    sendErrorPayload(state, payload);
  }

  function sendError(
    state: SessionState,
    code: GppErrorCode,
    message: string,
    extra: { ref?: string; retryAfterMs?: number; details?: ErrorDetails } = {},
  ): void {
    sendGppError(
      state,
      new GppError(code, message, {
        closeCode: false,
        ...(extra.ref === undefined ? {} : { ref: extra.ref }),
        ...(extra.retryAfterMs === undefined ? {} : { retryAfterMs: extra.retryAfterMs }),
        ...(extra.details === undefined ? {} : { details: extra.details }),
      }),
    );
  }

  function clearTimers(state: SessionState): void {
    clearTimeout(state.handshakeTimer ?? undefined);
    clearInterval(state.heartbeatTimer ?? undefined);
    clearInterval(state.timeoutTimer ?? undefined);
    state.handshakeTimer = null;
    state.heartbeatTimer = null;
    state.timeoutTimer = null;
  }

  function markClosed(state: SessionState, code: number, reason: string): void {
    if (state.phase === "closed") return;
    state.phase = "closed";
    if (state.resumeToken !== null) {
      resumeTokens.extendOnClose(state.resumeToken);
    }
    clearTimers(state);
    connections.delete(state);
    forgetGatewayIfIdle();
    if (
      state.userId !== null &&
      state.rigId !== null &&
      liveByUser.get(`${state.userId}:${state.rigId}:${state.lane}`) === state
    ) {
      liveByUser.delete(`${state.userId}:${state.rigId}:${state.lane}`);
    }
    const ws = state.ws;
    if (ws) {
      try {
        ws.close(code, reason);
      } catch (error) {
        logError("gpp_close_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    log("gpp_session_closed", {
      sessionId: state.sessionId ?? "",
      userId: state.userId ?? "",
      code,
    });
  }

  /** Sends an error + close pair and terminates the session. */
  function fail(state: SessionState, error: GppError): void {
    if (state.phase === "closed") return;
    sendGppError(state, error);
    const code = error.closeCode ?? ERROR_META[error.code].closeCode ?? 4004;
    const reason = closeReason(error.message);
    const payload: ClosePayload = {
      code,
      reason: error.message.slice(0, 256) || error.code,
      retryable: error.retryable,
      ...(error.retryAfterMs === undefined ? {} : { reconnectAfterMs: error.retryAfterMs }),
    };
    sendEnvelope(state, "close", payload);
    markClosed(state, code, reason);
  }

  function startHeartbeat(state: SessionState): void {
    clearTimers(state);
    state.heartbeatTimer = setInterval(() => {
      if (state.phase !== "ready" || !state.ws) return;
      try {
        state.ws.ping();
      } catch {
        return;
      }
      state.pingNonce += 1;
      sendEnvelope(state, "ping", { nonce: state.pingNonce });
    }, heartbeat.intervalMs);

    state.timeoutTimer = setInterval(
      () => {
        if (state.phase !== "ready") return;
        if (now() - state.lastSeenAt > heartbeat.timeoutMs) {
          fail(state, new GppError("HEARTBEAT_TIMEOUT", "no heartbeat or data within the timeout"));
        }
      },
      Math.min(1_000, heartbeat.intervalMs),
    );
  }

  function capabilityGranted(state: SessionState, capability: string): boolean {
    return state.capabilities.has(capability);
  }

  /** Fixed-window session budget; a rejection reports when the window resets. */
  function consumeBudget(
    window: { startedAt: number; count: number },
    rule: AdmissionRule,
  ): { allowed: boolean; retryAfterMs: number } {
    const current = now();
    if (current - window.startedAt >= rule.windowMs) {
      window.startedAt = current;
      window.count = 0;
    }
    window.count += 1;
    if (window.count <= rule.limit) return { allowed: true, retryAfterMs: 0 };
    return {
      allowed: false,
      retryAfterMs: Math.max(1, window.startedAt + rule.windowMs - current),
    };
  }

  /** Any limiter failure is an unavailable admission, never an open door. */
  async function admit(scope: "ip" | "user", key: string): Promise<AdmissionDecision> {
    try {
      return await admission.consume(scope, key);
    } catch (error) {
      logError("gpp_admission_failed", {
        scope,
        error: error instanceof Error ? error.message : String(error),
      });
      return { allowed: false, retryAfterMs: 1_000, unavailable: true };
    }
  }

  function sendVerdictPayload(state: SessionState, payload: VerdictPayload): void {
    sendEnvelope(state, "verdict", payload);
  }

  function verdictPayloadFrom(
    stored: StoredVerdict,
    shareId: string,
    duplicate: boolean,
  ): VerdictPayload {
    return {
      shareId,
      status: stored.status,
      stage: stored.stage,
      final: stored.final,
      duplicate,
      ...(stored.reasonCode === null ? {} : { reasonCode: stored.reasonCode }),
      ...(stored.score === null ? {} : { score: stored.score.toString() }),
      ...(stored.shift === null ? {} : { shift: stored.shift }),
      ...(stored.credit === null ? {} : { credit: stored.credit.toString() }),
      ...(stored.providerStatus === null && stored.providerReference === null
        ? {}
        : {
            provider: {
              status:
                stored.providerStatus === "accepted" ||
                stored.providerStatus === "rejected" ||
                stored.providerStatus === "stale"
                  ? stored.providerStatus
                  : stored.status,
              ...(stored.providerReference === null ? {} : { reference: stored.providerReference }),
            },
          }),
    };
  }

  function replayShare(state: SessionState, share: StoredShare): boolean {
    if (share.verdicts.length === 0) {
      sendError(state, "INTERNAL", "stored share has no verdict");
      return false;
    }
    // Revisions are append-only; only the newest verdict per stage describes
    // the share's current outcome.
    const latest = new Map<string, StoredVerdict>();
    for (const stored of share.verdicts) {
      latest.set(stored.stage, stored);
    }
    let sent = false;
    for (const stored of latest.values()) {
      // Without gpp/two-stage-verdict-1 the pool sends only resolved verdicts;
      // a provisional pool-stage acceptance must not leak through a replay.
      if (
        stored.stage === "pool" &&
        !stored.final &&
        !capabilityGranted(state, "gpp/two-stage-verdict-1")
      ) {
        continue;
      }
      if (stored.stage === "provider" && stored.final) {
        state.finalVerdictKeys.add(`${share.clientShareId}:${stored.revision}`);
      }
      sendVerdictPayload(state, verdictPayloadFrom(stored, share.clientShareId, true));
      sent = true;
    }
    return sent;
  }

  async function sendCreditSnapshot(state: SessionState): Promise<void> {
    if (
      state.phase !== "ready" ||
      !state.userId ||
      !state.epoch ||
      !capabilityGranted(state, "gpp/credit-1")
    ) {
      return;
    }
    try {
      const credit = await store.creditSnapshot(state.userId, state.epoch.epoch);
      sendEnvelope(state, "credit", {
        epoch: credit.epoch,
        acceptedShares: credit.acceptedShares,
        creditedScore: credit.creditedScore.toString(),
        pendingScore: credit.pendingScore.toString(),
        ...(credit.creditedShift > 0 ? { creditedShift: credit.creditedShift } : {}),
        unit: "score",
      });
    } catch (error) {
      logError("gpp_credit_snapshot_failed", {
        sessionId: state.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function pushSnapshot(state: SessionState, initial: boolean): Promise<void> {
    if (!state.userId || !state.rigId || state.snapshotInFlight) return;
    state.snapshotInFlight = true;
    try {
      let snapshot: JobSnapshot;
      try {
        snapshot = await options.jobSource.snapshotFor(
          {
            rigId: state.rigId,
            userId: state.userId,
          },
          state.lane,
        );
      } catch (error) {
        logError("gpp_job_source_failed", {
          sessionId: state.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        sendError(state, "PROVIDER_UNAVAILABLE", "provider state is unavailable", {
          retryAfterMs: 5_000,
        });
        return;
      }
      if (state.phase !== "ready") return;

      if (snapshot.epochMiningSeed !== undefined && snapshot.epochMiningSeed.byteLength !== 32) {
        logError("gpp_epoch_seed_invalid", {
          sessionId: state.sessionId,
          bytes: snapshot.epochMiningSeed.byteLength,
        });
        sendError(state, "PROVIDER_UNAVAILABLE", "provider scorer seed is malformed", {
          retryAfterMs: 5_000,
        });
        return;
      }
      let nextShiftLimit = state.shiftLimit;
      if (snapshot.shiftLimit !== undefined) {
        if (
          !Number.isInteger(snapshot.shiftLimit) ||
          snapshot.shiftLimit < 0 ||
          snapshot.shiftLimit > MAX_SHIFT
        ) {
          logError("gpp_shift_limit_invalid", {
            sessionId: state.sessionId,
            shiftLimit: snapshot.shiftLimit,
          });
          sendError(state, "PROVIDER_UNAVAILABLE", "provider shift limit is malformed", {
            retryAfterMs: 5_000,
          });
          return;
        }
        nextShiftLimit = snapshot.shiftLimit;
      }

      // A provider snapshot may still carry work in a non-mining phase or past
      // its acceptance window; retire it instead of serving more of it.
      let job = snapshot.job;
      const nowMs = now();
      if (job !== null && snapshot.epoch !== null && snapshot.epoch.phase !== "mining") {
        job = null;
      }
      if (job !== null && nowMs > job.deadline + shareDeadlineGraceMs) {
        job = null;
      }

      if (job) {
        const newJob = job.jobId !== state.currentJobId;
        if (newJob && snapshot.shiftLimit === undefined) {
          sendError(state, "PROVIDER_UNAVAILABLE", "provider task shift limit is unavailable", {
            retryAfterMs: 5_000,
          });
          return;
        }
        if (newJob && snapshot.epochMiningSeed === undefined) {
          sendError(state, "PROVIDER_UNAVAILABLE", "provider scorer seed is unavailable", {
            retryAfterMs: 5_000,
          });
          return;
        }
        if (nextShiftLimit === null) {
          sendError(state, "PROVIDER_UNAVAILABLE", "provider task shift limit is unavailable", {
            retryAfterMs: 5_000,
          });
          return;
        }
        if (!snapshot.epoch || job.epoch !== snapshot.epoch.epoch) {
          logError("gpp_job_epoch_mismatch", {
            sessionId: state.sessionId,
            jobId: job.jobId,
            jobEpoch: job.epoch,
            epoch: snapshot.epoch?.epoch ?? -1,
          });
          sendError(state, "PROVIDER_UNAVAILABLE", "provider job state is inconsistent", {
            retryAfterMs: 5_000,
          });
          return;
        }
        try {
          assertServableJob(job);
        } catch (error) {
          logError("gpp_job_invalid", {
            sessionId: state.sessionId,
            jobId: job.jobId,
            error: error instanceof Error ? error.message : String(error),
          });
          sendError(state, "PROVIDER_UNAVAILABLE", "provider job could not be served", {
            retryAfterMs: 5_000,
          });
          return;
        }
      }

      const previousJobId = state.currentJobId;
      const previousJobDeadline = state.currentJobDeadline;
      const previousJobEpoch = state.currentJobEpoch;
      const previousEpoch = state.epoch;
      const previousDifficulty = state.difficulty;
      const jobChanged = job !== null && job.jobId !== previousJobId;

      // A snapshot without a job does not invalidate work that is still valid:
      // while the same epoch is mining and the deadline holds, a transient
      // provider outage must not waste shares the pool already issued.
      const keepPreviousJob =
        previousJobId !== null &&
        job === null &&
        previousJobDeadline !== null &&
        nowMs <= previousJobDeadline &&
        (snapshot.epoch === null ||
          (snapshot.epoch.epoch === previousJobEpoch && snapshot.epoch.phase === "mining"));

      let cancelReason: "replaced" | "expired" | "epoch_closed" | null = null;
      let replacementJobId: string | undefined;
      if (previousJobId !== null && job?.jobId !== previousJobId && !keepPreviousJob) {
        const phase = snapshot.epoch?.phase ?? state.epoch?.phase ?? null;
        const sameEpoch = snapshot.epoch === null || snapshot.epoch.epoch === previousJobEpoch;
        if (job !== null && sameEpoch && phase === "mining") {
          cancelReason = "replaced";
          replacementJobId = job.jobId;
        } else if (!sameEpoch || phase === "closing" || phase === "closed") {
          cancelReason = "epoch_closed";
        } else {
          cancelReason = "expired";
        }
      }

      // Persist a new job before it is announced; a persistence failure leaves
      // the session on its previous valid job.
      if (jobChanged && job !== null && snapshot.epoch !== null) {
        try {
          await store.saveJob(job, state.userId, snapshot.epoch);
        } catch (error) {
          logError("gpp_job_persist_failed", {
            sessionId: state.sessionId,
            jobId: job.jobId,
            error: error instanceof Error ? error.message : String(error),
          });
          sendError(state, "PROVIDER_UNAVAILABLE", "provider job could not be served", {
            retryAfterMs: 5_000,
          });
          return;
        }
        if (state.phase !== "ready") return;
      }

      if (cancelReason !== null && previousJobId !== null) {
        state.cancelledJobId = previousJobId;
        state.cancelledJobReason = cancelReason;
        sendEnvelope(state, "job_cancel", {
          jobId: previousJobId,
          reason: cancelReason,
          ...(replacementJobId === undefined ? {} : { replacementJobId }),
        });
      }

      if (snapshot.epoch) state.epoch = snapshot.epoch;
      if (snapshot.difficulty) state.difficulty = snapshot.difficulty;
      if (snapshot.epochMiningSeed !== undefined) state.epochMiningSeed = snapshot.epochMiningSeed;
      state.shiftLimit = nextShiftLimit;

      if (job !== null) {
        state.currentJobId = job.jobId;
        state.currentJobDeadline = job.deadline;
        state.currentJobEpoch = job.epoch;
      } else if (!keepPreviousJob) {
        state.currentJobId = null;
        state.currentJobDeadline = null;
        state.currentJobEpoch = null;
      }

      const epochChanged =
        snapshot.epoch !== null &&
        (previousEpoch === null ||
          previousEpoch.epoch !== snapshot.epoch.epoch ||
          previousEpoch.phase !== snapshot.epoch.phase);
      const difficultyChanged =
        snapshot.difficulty !== null &&
        (previousDifficulty === null ||
          previousDifficulty.pool !== snapshot.difficulty.pool ||
          previousDifficulty.network !== snapshot.difficulty.network);

      if (snapshot.epoch !== null && (initial || epochChanged)) {
        sendEnvelope(state, "epoch", snapshot.epoch);
      }
      if (jobChanged && job !== null) {
        sendEnvelope(state, "job", miningJobToPayload(job));
      }
      if (snapshot.difficulty !== null && (initial || difficultyChanged)) {
        sendEnvelope(state, "difficulty", {
          pool: snapshot.difficulty.pool.toString(),
          network: snapshot.difficulty.network.toString(),
          effectiveFrom: snapshot.difficulty.effectiveFrom,
        });
      }
      // The provider worker finalizes verdicts out of band, so credit-capable
      // sessions also refresh their totals on the periodic snapshot.
      if (initial || jobChanged || epochChanged || capabilityGranted(state, "gpp/credit-1")) {
        await sendCreditSnapshot(state);
      }
    } finally {
      state.snapshotInFlight = false;
    }
  }

  /** Pushes provider changes to every ready session without overlapping runs. */
  async function refreshSessions(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      const ready = [...connections].filter((state) => state.phase === "ready");
      await Promise.all(
        ready.map(async (state) => {
          if (state.snapshotInFlight) return;
          try {
            await pushSnapshot(state, false);
          } catch (error) {
            logError("gpp_snapshot_refresh_failed", {
              sessionId: state.sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }),
      );
      await pollFinalVerdicts();
    } finally {
      refreshing = false;
    }
  }

  /**
   * Push provider-final verdicts written by the submission worker to this live
   * session. The cursor is durable state (`verdict.created_at`, `verdict.id`),
   * so a final written between two polls is never missed and a keyset boundary
   * never repeats a frame on the same socket.
   */
  async function pollFinalVerdictsFor(state: SessionState): Promise<void> {
    if (state.phase !== "ready" || state.userId === null || state.finalVerdictInFlight) return;
    state.finalVerdictInFlight = true;
    try {
      const records: FinalVerdictRecord[] = await store.finalVerdictsSince(
        state.userId,
        state.finalVerdictCursor,
        FINAL_VERDICT_POLL_LIMIT,
      );
      let cursor = state.finalVerdictCursor;
      let pushed = 0;
      for (const record of records) {
        if (state.phase !== "ready") return;
        cursor = { createdAt: record.verdict.createdAt, id: record.verdict.id };
        const key = `${record.clientShareId}:${record.verdict.revision}`;
        if (state.finalVerdictKeys.has(key)) continue;
        state.finalVerdictKeys.add(key);
        if (state.finalVerdictKeys.size > FINAL_VERDICT_KEY_LIMIT) {
          const oldest = state.finalVerdictKeys.values().next().value;
          if (oldest !== undefined) state.finalVerdictKeys.delete(oldest);
        }
        sendVerdictPayload(state, verdictPayloadFrom(record.verdict, record.clientShareId, false));
        pushed += 1;
      }
      state.finalVerdictCursor = cursor;
      if (pushed > 0) await sendCreditSnapshot(state);
    } catch (error) {
      logError("gpp_final_verdict_poll_failed", {
        sessionId: state.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      state.finalVerdictInFlight = false;
    }
  }

  async function pollFinalVerdicts(): Promise<void> {
    const ready = [...connections].filter((state) => state.phase === "ready");
    await Promise.all(ready.map((state) => pollFinalVerdictsFor(state)));
  }

  async function pushResumeReplay(state: SessionState): Promise<void> {
    if (!state.userId) return;
    try {
      const since = new Date(now() - RESUME_REPLAY_WINDOW_MS);
      const shares = await store.replayVerdicts(state.userId, since, RESUME_REPLAY_LIMIT);
      for (const share of shares) {
        if (state.phase !== "ready") return;
        replayShare(state, share);
      }
    } catch (error) {
      logError("gpp_resume_replay_failed", {
        sessionId: state.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      sendError(state, "INTERNAL", "verdict replay failed");
    }
  }

  function issueResumeToken(state: SessionState): string | undefined {
    if (!state.sessionId || !state.userId || !state.rigId) return undefined;
    if (!capabilityGranted(state, "gpp/resume-1")) return undefined;
    const client = state.clientIdentity;
    if (!client) return undefined;
    return resumeTokens.issue({
      userId: state.userId,
      rigId: state.rigId,
      sessionId: state.sessionId,
      lane: state.lane,
      clientName: client.name,
      clientPlatform: client.platform,
      clientVersion: client.version,
      capabilities: [...state.capabilities],
    }).token;
  }

  /** Server-assigned lane: the lowest free lane for this rig's live sessions. */
  function nextLane(identity: RigIdentity): number {
    for (let lane = 0; lane < 64; lane += 1) {
      if (!liveByUser.has(`${identity.userId}:${identity.rigId}:${lane}`)) return lane;
    }
    return 0;
  }

  function installSession(state: SessionState, identity: RigIdentity, userId: string): void {
    // One lease per GPU. Each lane is one GPU/session; a rig may hold several
    // lanes, but never more than one for the same GPU.
    const key = `${userId}:${identity.rigId}:${state.lane}`;
    const previous = liveByUser.get(key);
    if (previous && previous !== state) {
      fail(previous, new GppError("SESSION_REPLACED", "another connection took over this session"));
    }
    state.userId = userId;
    state.rigId = identity.rigId;
    liveByUser.set(key, state);
    rememberGateway();
  }

  async function handleHello(
    state: SessionState,
    envelope: Extract<Envelope, { type: "hello" }>,
  ): Promise<void> {
    if (state.phase !== "awaiting_hello") {
      fail(state, new GppError("PROTOCOL_VIOLATION", "a connection accepts exactly one hello"));
      return;
    }
    // Claim the handshake synchronously so a pipelined second hello or share
    // cannot race the asynchronous credential lookup.
    state.phase = "authenticating";
    // The 10-second AUTH_REQUIRED deadline applies to receiving `hello`. Once a
    // syntactically valid hello is in hand, a slow credential lookup is an
    // internal delay (1013) rather than a missing-auth failure.
    clearTimeout(state.handshakeTimer ?? undefined);
    state.handshakeTimer = setTimeout(() => {
      if (state.phase === "authenticating") {
        fail(
          state,
          new GppError("INTERNAL", "authentication did not complete in time", {
            closeCode: 1013,
          }),
        );
      }
    }, handshakeTimeoutMs);
    const payload = envelope.payload;

    // Authentication precedes version/capability checks (spec/05-errors.md §8).
    // Decode already rejected a hello without any auth token as AUTH_REQUIRED.
    const rigToken = payload.auth.rigToken;
    if (rigToken === undefined) {
      fail(
        state,
        new GppError("AUTH_REQUIRED", "hello.auth.rigToken is required", {
          ref: envelope.id,
        }),
      );
      return;
    }

    let identity: GatewayRigIdentity | null;
    try {
      identity = await authenticate(rigToken);
    } catch (error) {
      logError("gpp_rig_auth_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      fail(
        state,
        new GppError("INTERNAL", "rig authentication is unavailable", {
          closeCode: 1013,
          ref: envelope.id,
        }),
      );
      return;
    }
    if (!identity) {
      fail(
        state,
        new GppError("AUTH_INVALID", "rig token is unknown, revoked, or malformed", {
          ref: envelope.id,
        }),
      );
      return;
    }
    if (identity.forbidden === true) {
      fail(
        state,
        new GppError("AUTH_FORBIDDEN", "this account is not permitted to mine", {
          ref: envelope.id,
        }),
      );
      return;
    }
    if (state.phase !== "authenticating") return;

    const admitted = await admit("user", identity.userId);
    if (!admitted.allowed) {
      fail(
        state,
        new GppError("SERVER_OVERLOADED", "too many handshakes for this account", {
          retryAfterMs: admitted.retryAfterMs,
          ref: envelope.id,
        }),
      );
      return;
    }
    if (state.phase !== "authenticating") return;

    const versionMatch = SEMVER_PATTERN.exec(payload.protocolVersion);
    if (!versionMatch || versionMatch[4] !== undefined) {
      fail(
        state,
        new GppError(
          "VERSION_UNSUPPORTED",
          `protocol version ${payload.protocolVersion} is not a stable GPP/1 release`,
          { ref: envelope.id },
        ),
      );
      return;
    }
    const major = Number(versionMatch[1]);
    if (major !== 1) {
      fail(
        state,
        new GppError("VERSION_UNSUPPORTED", `protocol major ${String(major)} is not supported`, {
          ref: envelope.id,
        }),
      );
      return;
    }
    const clientMinor = Number(versionMatch[2]);
    const negotiatedVersion = `1.${Math.min(clientMinor, GPP_MINOR)}.0`;

    const requested = [...new Set(payload.capabilities)];
    let granted: string[];
    let sessionId: string;
    let resumed = false;
    let resumeLane: number | undefined;

    if (payload.resume) {
      if (!requested.includes("gpp/resume-1")) {
        fail(
          state,
          new GppError("RESUME_UNKNOWN", "resume was not negotiated", { ref: envelope.id }),
        );
        return;
      }
      const binding: ResumeClientBinding = {
        userId: identity.userId,
        rigId: identity.rigId,
        clientName: payload.client.name,
        clientPlatform: payload.client.platform,
        clientVersion: payload.client.version,
      };
      const record = resumeTokens.consume(payload.resume.token, binding);
      if (!record) {
        fail(
          state,
          new GppError("RESUME_UNKNOWN", "resume token is unknown, expired, or already used", {
            ref: envelope.id,
          }),
        );
        return;
      }
      sessionId = record.sessionId;
      resumeLane = record.lane;
      resumed = true;
      const previous = new Set(record.capabilities);
      granted = requested.filter(
        (capability) => POOL_CAPABILITY_SET[capability] === true && previous.has(capability),
      );
    } else {
      granted = requested.filter((capability) => POOL_CAPABILITY_SET[capability] === true);
      sessionId = ulid(now());
    }

    if (payload.accountingMode !== undefined) {
      try {
        await recordAccountingMode({
          userId: identity.userId,
          rigId: identity.rigId,
          mode: payload.accountingMode,
          requestId: envelope.id,
        });
      } catch (error) {
        logError("gpp_accounting_mode_failed", {
          rigId: identity.rigId,
          error: error instanceof Error ? error.message : String(error),
        });
        fail(
          state,
          new GppError("INTERNAL", "accounting mode could not be recorded", {
            closeCode: 1013,
            ref: envelope.id,
          }),
        );
        return;
      }
      if (state.phase !== "authenticating") return;
    }

    state.lane = payload.lane ?? resumeLane ?? nextLane(identity);
    installSession(state, identity, identity.userId);
    state.sessionId = sessionId;
    state.negotiatedVersion = negotiatedVersion;
    state.capabilities = new Set(granted);
    state.clientIdentity = {
      name: payload.client.name,
      platform: payload.client.platform,
      version: payload.client.version,
    };
    state.phase = "ready";
    state.lastSeenAt = now();
    // Resume replay covers an earlier verdict backlog; a fresh session starts
    // just before the handshake boundary so a clock-skewed final cannot slip
    // between the welcome and the first durable poll.
    state.finalVerdictCursor = {
      createdAt: new Date(state.lastSeenAt - FINAL_VERDICT_CURSOR_OVERLAP_MS),
      id: FINAL_VERDICT_ZERO_ID,
    };
    state.finalVerdictKeys.clear();
    if (state.handshakeTimer !== null) {
      clearTimeout(state.handshakeTimer);
      state.handshakeTimer = null;
    }

    const resumeToken = issueResumeToken(state);
    state.resumeToken = resumeToken ?? null;
    sendEnvelope(state, "welcome", {
      sessionId,
      protocolVersion: negotiatedVersion,
      capabilities: granted,
      serverTime: now(),
      heartbeat,
      ...(resumeToken === undefined ? {} : { resumeToken }),
      resumed,
      limits: {
        maxFrameBytes: 262_144,
        maxInflightShares,
        shareDeadlineGraceMs,
      },
      rigId: identity.rigId,
      userId: identity.userId,
    });

    const skewMs = envelope.ts - now();
    if (Math.abs(skewMs) > CLOCK_SKEW_TOLERANCE_MS) {
      sendError(
        state,
        "CLOCK_SKEW",
        "sender clock differs from the pool clock by more than 120 s",
        {
          details: { skewMs },
        },
      );
    }

    startHeartbeat(state);
    if (resumed) {
      await pushResumeReplay(state);
      // A share received before the replay window can still be finalized
      // while the miner is offline. Start the durable poll at the replay
      // horizon; verdicts just replayed are already in `finalVerdictKeys`.
      state.finalVerdictCursor = {
        createdAt: new Date(now() - RESUME_REPLAY_WINDOW_MS),
        id: FINAL_VERDICT_ZERO_ID,
      };
    }
    await pushSnapshot(state, true);
    await pollFinalVerdictsFor(state);

    log("gpp_session_ready", {
      sessionId,
      rigId: identity.rigId,
      userId: identity.userId,
      lane: state.lane,
      resumed,
      version: negotiatedVersion,
      clientVersion: state.clientIdentity?.version ?? "",
      capabilities: granted.join(","),
      serverVersion: GPP_VERSION,
    });
  }

  type RecordOutcome =
    | { kind: "recorded"; share: StoredShare }
    | { kind: "solution_conflict" }
    | { kind: "replayed"; share: StoredShare };

  function uniqueViolationConstraint(error: unknown): string | null {
    if (error === null || typeof error !== "object") return null;
    if (!("code" in error) || error.code !== "23505") return null;
    if ("constraint_name" in error && typeof error.constraint_name === "string") {
      return error.constraint_name;
    }
    return "";
  }

  async function recordShareOutcome(
    state: SessionState,
    payload: SharePayload,
    nonce: bigint,
    verdict: RecordShareVerdict,
  ): Promise<RecordOutcome> {
    if (!state.userId) throw new Error("session has no user");
    try {
      const share = await store.recordShare({
        userId: state.userId,
        jobId: payload.jobId,
        clientShareId: payload.shareId,
        nonce,
        solution: payload.solution,
        receivedAt: new Date(now()),
        verdict,
      });
      return { kind: "recorded", share };
    } catch (error) {
      const constraint = uniqueViolationConstraint(error);
      if (constraint === null) throw error;
      if (constraint === "shares_job_solution_unique") {
        return { kind: "solution_conflict" };
      }
      const existing = await store.findShareByClientId(state.userId, payload.shareId);
      if (existing) return { kind: "replayed", share: existing };
      throw error;
    }
  }

  async function recordAndSendVerdict(
    state: SessionState,
    payload: SharePayload,
    nonce: bigint,
    verdict: RecordShareVerdict,
  ): Promise<void> {
    const outcome = await recordShareOutcome(state, payload, nonce, verdict);
    if (outcome.kind === "solution_conflict") {
      sendVerdictPayload(state, {
        shareId: payload.shareId,
        status: "stale",
        stage: "pool",
        final: true,
        duplicate: false,
        reasonCode: "SHARE_DUPLICATE",
      });
      return;
    }
    const stored = outcome.share.verdicts.at(-1);
    if (!stored) {
      sendError(state, "INTERNAL", "share was recorded without a verdict");
      return;
    }
    sendVerdictPayload(
      state,
      verdictPayloadFrom(stored, payload.shareId, outcome.kind === "replayed"),
    );
    await sendCreditSnapshot(state);
  }

  async function processShare(
    state: SessionState,
    envelope: Extract<Envelope, { type: "share" }>,
  ): Promise<void> {
    const payload = envelope.payload;
    if (state.phase !== "ready" || !state.userId) {
      fail(state, new GppError("PROTOCOL_VIOLATION", "share received before welcome"));
      return;
    }

    const existing = await store.findShareByClientId(state.userId, payload.shareId);
    if (existing) {
      const nonce = BigInt(payload.nonce);
      const sameContent =
        existing.jobId === payload.jobId &&
        existing.nonce === nonce &&
        bytesToHex(existing.solutionHash) === sha256Hex(payload.solution);
      if (!sameContent) {
        sendError(state, "INVALID_PAYLOAD", "shareId was reused with different content", {
          ref: envelope.id,
        });
        return;
      }
      replayShare(state, existing);
      return;
    }

    const storedJob = await store.getJob(state.userId, payload.jobId);
    if (!storedJob) {
      sendError(state, "JOB_UNKNOWN", "jobId is not known to this session", {
        ref: envelope.id,
      });
      return;
    }
    const job = storedJob.job;
    const nonce = BigInt(payload.nonce);

    if (storedJob.cancelledAt !== null) {
      const cancelCode =
        storedJob.cancelReason === "expired"
          ? "DEADLINE_PASSED"
          : storedJob.cancelReason === "draining" || storedJob.cancelReason === null
            ? "JOB_CANCELLED"
            : "JOB_STALE";
      await recordAndSendVerdict(state, payload, nonce, {
        status: "stale",
        final: true,
        reasonCode: cancelCode,
      });
      return;
    }
    if (state.currentJobId !== job.jobId) {
      // An expired job retired by the pool is reported as a deadline miss; any
      // other retired job is simply stale for this session.
      const retiredExpired =
        state.cancelledJobId === job.jobId && state.cancelledJobReason === "expired";
      await recordAndSendVerdict(state, payload, nonce, {
        status: "stale",
        final: true,
        reasonCode: retiredExpired ? "DEADLINE_PASSED" : "JOB_STALE",
      });
      return;
    }
    const epoch = state.epoch;
    if (epoch?.phase !== "mining" || epoch.epoch !== job.epoch) {
      await recordAndSendVerdict(state, payload, nonce, {
        status: "stale",
        final: true,
        reasonCode: "JOB_STALE",
      });
      return;
    }
    if (now() > job.deadline + shareDeadlineGraceMs) {
      await recordAndSendVerdict(state, payload, nonce, {
        status: "stale",
        final: true,
        reasonCode: "DEADLINE_PASSED",
      });
      return;
    }
    // `nonce` is the uint64 search-hint counter, not the canonical K budget.
    // Canonicality is checked from the 32-byte solution by the share scorer.
    // Dedup is on the full solution bytes; the uint64 nonce is only a
    // search-index hint and may collide between distinct solutions.
    const solutionHash = sha256(payload.solution);
    const solutionOwner = await store.findShareBySolution(job.jobId, solutionHash);
    if (solutionOwner && solutionOwner.clientShareId !== payload.shareId) {
      sendVerdictPayload(state, {
        shareId: payload.shareId,
        status: "stale",
        stage: "pool",
        final: true,
        duplicate: false,
        reasonCode: "SHARE_DUPLICATE",
      });
      return;
    }

    let score: bigint;
    let shift: number | undefined;
    let parentRating: { score: bigint; shift: number } | undefined;
    try {
      const result = await scorer.scoreShare({
        job,
        nonce,
        solution: payload.solution,
        ...(state.epochMiningSeed === null ? {} : { epochMiningSeed: state.epochMiningSeed }),
        ...(state.shiftLimit === null ? {} : { shiftLimit: state.shiftLimit }),
      });
      if (result.shift !== undefined && (!Number.isInteger(result.shift) || result.shift < 0)) {
        throw new ShareInvalidError("scorer returned a malformed shift");
      }
      score = requireScore(result.score, "score");
      shift = result.shift;
      if (result.parent !== undefined) {
        if (typeof result.parent !== "object" || result.parent === null) {
          throw new ShareInvalidError("scorer returned a malformed parent rating");
        }
        const parentScore = requireScore(result.parent.score, "parent score");
        if (!Number.isInteger(result.parent.shift) || result.parent.shift < 0) {
          throw new ShareInvalidError("scorer returned a malformed parent shift");
        }
        parentRating = { score: parentScore, shift: result.parent.shift };
      }
    } catch (error) {
      if (error instanceof ScorerUnavailableError) {
        sendError(
          state,
          "SCORER_UNAVAILABLE",
          "scorer is unavailable; the share was not recorded",
          {
            ref: envelope.id,
            retryAfterMs: 1_000,
          },
        );
        return;
      }
      if (error instanceof ShareInvalidError) {
        log("gpp_share_invalid", {
          sessionId: state.sessionId ?? "",
          shareId: payload.shareId,
          reason: error.message,
        });
        await recordAndSendVerdict(state, payload, nonce, {
          status: "rejected",
          final: true,
          reasonCode: "SHARE_INVALID",
        });
        return;
      }
      throw error;
    }

    // Local depth gate. A shift-only result above the frame-0 threshold is
    // valid; a non-root child must strictly beat its parent re-rated on this
    // task data. Missing scorer inputs are a scorer failure, not a verdict.
    if (shift === undefined) {
      sendError(state, "SCORER_UNAVAILABLE", "scorer did not report a shift", {
        ref: envelope.id,
        retryAfterMs: 5_000,
      });
      return;
    }
    const evaluation = evaluateShareRating({
      score,
      shift,
      shiftLimit: state.shiftLimit ?? undefined,
      threshold: job.thresholds.pool,
      parent: parentRating,
      parentIsRoot: isRootParent(job.parent),
      jobParentShift: job.parent.shift,
    });
    if (!evaluation.ok) {
      if (
        evaluation.reason === "SHIFT_UNAVAILABLE" ||
        evaluation.reason === "PARENT_RATING_UNAVAILABLE"
      ) {
        sendError(
          state,
          "SCORER_UNAVAILABLE",
          `scorer cannot prove depth acceptance (${evaluation.reason})`,
          { ref: envelope.id, retryAfterMs: 5_000 },
        );
        return;
      }
      await recordAndSendVerdict(state, payload, nonce, {
        status: "rejected",
        final: true,
        reasonCode: evaluation.reason,
        score,
        shift,
        ...(parentRating === undefined ? {} : { parentScore: parentRating.score }),
        ...(parentRating === undefined ? {} : { parentShift: parentRating.shift }),
      });
      return;
    }

    const outcome = await recordShareOutcome(state, payload, nonce, {
      status: "accepted",
      final: false,
      score,
      shift,
      ...(parentRating === undefined ? {} : { parentScore: parentRating.score }),
      ...(parentRating === undefined ? {} : { parentShift: parentRating.shift }),
    });
    if (outcome.kind === "solution_conflict") {
      sendVerdictPayload(state, {
        shareId: payload.shareId,
        status: "stale",
        stage: "pool",
        final: true,
        duplicate: false,
        reasonCode: "SHARE_DUPLICATE",
      });
      return;
    }
    const stored = outcome.share.verdicts.at(-1);
    if (!stored) {
      sendError(state, "INTERNAL", "share was recorded without a verdict");
      return;
    }

    if (capabilityGranted(state, "gpp/two-stage-verdict-1")) {
      sendVerdictPayload(
        state,
        verdictPayloadFrom(stored, payload.shareId, outcome.kind === "replayed"),
      );
    }
    // Without two-stage the accepted share stays pending; the provider-final
    // verdict is the single verdict this session receives, so nothing is sent
    // until the submission worker resolves it.
    await sendCreditSnapshot(state);
  }

  async function handleShare(
    state: SessionState,
    envelope: Extract<Envelope, { type: "share" }>,
  ): Promise<void> {
    const shareBudget = consumeBudget(state.shareWindow, budgets.share);
    if (!shareBudget.allowed) {
      state.shareRateStrikes += 1;
      if (state.shareRateStrikes >= budgets.shareAbuseStrikes) {
        fail(
          state,
          new GppError("RATE_LIMITED", "share rate limit exceeded persistently", {
            retryAfterMs: shareBudget.retryAfterMs,
            ref: envelope.id,
          }),
        );
        return;
      }
      sendError(state, "RATE_LIMITED", "share rate limit exceeded", {
        ref: envelope.id,
        retryAfterMs: shareBudget.retryAfterMs,
      });
      return;
    }
    if (state.shareWindow.count === 1) state.shareRateStrikes = 0;
    const shareId = envelope.payload.shareId;
    const inflight = state.inflightShares.get(shareId);
    if (inflight !== undefined) {
      // Coalesce a retransmission with the first attempt instead of spending a
      // second in-flight slot: the idempotency lookup then replays the stored
      // verdict, or retries because the share was never recorded.
      await inflight;
      if (state.phase === "ready") await processShare(state, envelope);
      return;
    }
    if (state.pendingShares.size >= maxInflightShares) {
      backpressureEvents += 1;
      state.backpressureStrikes += 1;
      if (state.backpressureStrikes >= budgets.shareAbuseStrikes) {
        fail(
          state,
          new GppError("RATE_LIMITED", "in-flight share limit exceeded persistently", {
            retryAfterMs: 250,
            ref: envelope.id,
          }),
        );
        return;
      }
      if (state.backpressureStrikes > 1) {
        sendError(state, "RATE_LIMITED", "in-flight share limit exceeded repeatedly", {
          ref: envelope.id,
          retryAfterMs: 250,
        });
        return;
      }
      sendError(state, "BACKPRESSURE", "in-flight share window is full", {
        ref: envelope.id,
        retryAfterMs: 250,
      });
      return;
    }
    state.backpressureStrikes = 0;
    sharesReceived += 1;
    state.pendingShares.add(shareId);
    const work = processShare(state, envelope);
    state.inflightShares.set(
      shareId,
      work.catch(() => {}),
    );
    try {
      await work;
    } finally {
      state.pendingShares.delete(shareId);
      state.inflightShares.delete(shareId);
    }
  }

  type HashratePayload = Extract<Envelope, { type: "hashrate" }>["payload"];
  type AggregateHashrate = Omit<HashratePayload, "devices"> & {
    devices: Array<NonNullable<HashratePayload["devices"]>[number]>;
  };

  function aggregateRigTelemetry(state: SessionState): AggregateHashrate {
    const payload = state.lastHashrate;
    if (payload === null || state.userId === null || state.rigId === null) {
      return {
        sampledAt: Date.now(),
        windowMs: 1000,
        hashesPerSecond: "0.0",
        devices: [],
      };
    }
    const peers = [...liveByUser.values()].filter(
      (peer) =>
        peer !== state &&
        peer.userId === state.userId &&
        peer.rigId === state.rigId &&
        peer.lastHashrate !== null,
    );
    if (peers.length === 0) return payload as unknown as AggregateHashrate;
    let hashes = Number(payload.hashesPerSecond);
    if (!Number.isFinite(hashes)) hashes = 0;
    let submitted = payload.shares?.submitted ?? 0;
    let accepted = payload.shares?.accepted ?? 0;
    let rejected = payload.shares?.rejected ?? 0;
    let threads = payload.threads ?? 0;
    const devices = new Map<string, (typeof payload.devices)[number]>();
    for (const device of payload.devices) devices.set(device.id, device);
    let anyRunning = payload.state === "running";
    let anyError = payload.errorCode !== null;
    let jobId = payload.jobId ?? null;
    let jobIdsDiffer = false;
    for (const peer of peers) {
      const sample = peer.lastHashrate;
      if (sample === null) continue;
      const value = Number(sample.hashesPerSecond);
      if (Number.isFinite(value)) hashes += value;
      submitted += sample.shares?.submitted ?? 0;
      accepted += sample.shares?.accepted ?? 0;
      rejected += sample.shares?.rejected ?? 0;
      threads = Math.max(threads, sample.threads ?? 0);
      for (const device of sample.devices) devices.set(device.id, device);
      anyRunning ||= sample.state === "running";
      anyError ||= sample.errorCode !== null;
      const peerJob = sample.jobId ?? null;
      if (peerJob !== null) {
        if (jobId === null) jobId = peerJob;
        else if (jobId !== peerJob) jobIdsDiffer = true;
      }
    }
    const retained = retainedDevices.get(state.rigId) ?? new Map();
    const cutoff = now() - 300_000;
    for (const [id, entry] of retained) {
      if (entry.at < cutoff) retained.delete(id);
    }
    for (const [id, device] of devices) {
      retained.set(id, { device, at: now() });
    }
    for (const [id, entry] of retained) {
      if (!devices.has(id)) devices.set(id, entry.device);
    }
    retainedDevices.set(state.rigId, retained);
    return {
      ...payload,
      // A rig has one job per lane. Showing whichever lane wrote last makes the
      // id flicker every telemetry tick; report it only when every lane agrees.
      jobId: jobIdsDiffer ? null : jobId,
      hashesPerSecond: hashes.toFixed(1),
      threads: threads > 0 ? threads : undefined,
      devices: Array.from(devices.values()),
      shares: { submitted, accepted, rejected },
      state: anyError ? "error" : anyRunning ? "running" : undefined,
    } as unknown as AggregateHashrate;
  }

  function handleHashrate(
    state: SessionState,
    envelope: Extract<Envelope, { type: "hashrate" }>,
  ): void {
    if (!capabilityGranted(state, "gpp/hashrate-1")) {
      sendError(state, "CAPABILITY_UNSUPPORTED", "gpp/hashrate-1 was not granted", {
        ref: envelope.id,
      });
      return;
    }
    const budget = consumeBudget(state.hashrateWindow, budgets.hashrate);
    if (!budget.allowed) {
      sendError(state, "RATE_LIMITED", "hashrate telemetry is limited to one per second", {
        ref: envelope.id,
        retryAfterMs: budget.retryAfterMs,
      });
      return;
    }
    state.lastHashrate = {
      sampledAt: envelope.payload.sampledAt,
      windowMs: envelope.payload.windowMs,
      hashesPerSecond: envelope.payload.hashesPerSecond,
      devices: envelope.payload.devices ?? [],
      details: envelope.payload.details ?? null,
      backend: envelope.payload.backend ?? null,
      threads: envelope.payload.threads ?? null,
      jobId: envelope.payload.jobId ?? null,
      shares: envelope.payload.shares ?? null,
      state: envelope.payload.state ?? null,
      errorCode: envelope.payload.errorCode ?? null,
      errorMessage: envelope.payload.errorMessage ?? null,
    };
    const reportedState = envelope.payload.state ?? null;
    const reportedError = envelope.payload.errorCode ?? null;
    if (reportedState !== state.lastTelemetryState || reportedError !== state.lastTelemetryError) {
      state.lastTelemetryState = reportedState;
      state.lastTelemetryError = reportedError;
      log("gpp_worker_state", {
        ...(state.rigId === null ? {} : { rigId: state.rigId }),
        lane: state.lane,
        state: reportedState ?? "",
        backend: envelope.payload.backend ?? "",
        errorCode: reportedError ?? "",
        errorMessage: envelope.payload.errorMessage ?? "",
      });
    }
    if (now() - state.lastTelemetryLogAt >= 30_000) {
      state.lastTelemetryLogAt = now();
      const details = envelope.payload.details as
        | {
            attempts?: number;
            candidates?: number;
            shares?: { submitted?: number; accepted?: number; rejected?: number };
          }
        | null
        | undefined;
      log("gpp_worker_sample", {
        lane: state.lane,
        state: envelope.payload.state ?? "",
        backend: envelope.payload.backend ?? "",
        threads: envelope.payload.threads ?? 0,
        hashesPerSecond: envelope.payload.hashesPerSecond,
        attempts: details?.attempts ?? 0,
        candidates: details?.candidates ?? 0,
        submitted: envelope.payload.shares?.submitted ?? 0,
        accepted: envelope.payload.shares?.accepted ?? 0,
        rejected: envelope.payload.shares?.rejected ?? 0,
        jobId: envelope.payload.jobId ?? "",
        errorCode: envelope.payload.errorCode ?? "",
      });
    }
    if (state.rigId) {
      const rigId = state.rigId;
      const epoch = state.epoch?.epoch ?? 0;
      const aggregate = aggregateRigTelemetry(state);
      void store
        .saveTelemetry({
          rigId,
          epoch,
          sampledAt: new Date(aggregate.sampledAt),
          windowMs: aggregate.windowMs,
          hashesPerSecond: aggregate.hashesPerSecond,
          devices: [...(aggregate.devices ?? [])],
          details: aggregate.details,
          backend: aggregate.backend,
          threads: aggregate.threads ?? undefined,
          jobId: aggregate.jobId ?? undefined,
          shares: aggregate.shares,
          state: aggregate.state ?? undefined,
          errorCode: aggregate.errorCode,
          errorMessage: aggregate.errorMessage,
        })
        .catch((error: unknown) => {
          // Telemetry is advisory, but a persistent write failure must be
          // visible to an operator instead of silently erasing live data.
          log("rig_telemetry_write_failed", {
            rigId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
  }

  function handlePing(state: SessionState, envelope: Extract<Envelope, { type: "ping" }>): void {
    const budget = consumeBudget(state.pingWindow, budgets.ping);
    if (!budget.allowed) {
      // Rejected pings get an error only; echoing a pong would double the
      // outbound work of a ping flood (spec/05-errors.md §7, 06 §9).
      sendError(state, "RATE_LIMITED", "application pings are limited to one per second", {
        ref: envelope.id,
        retryAfterMs: budget.retryAfterMs,
      });
      return;
    }
    const pong: PongPayload = { nonce: envelope.payload.nonce, serverTime: now() };
    sendEnvelope(state, "pong", pong);
  }

  function handleClientClose(
    state: SessionState,
    envelope: Extract<Envelope, { type: "close" }>,
  ): void {
    markClosed(state, envelope.payload.code, closeReason(envelope.payload.reason));
  }

  async function onMessage(
    ws: ServerWebSocket<GppSocketData>,
    message: string | Buffer,
  ): Promise<void> {
    const state = ws.data.state;
    state.ws = ws;
    state.lastSeenAt = now();

    if (typeof message === "string") {
      markClosed(state, 1003, "text frames are not supported");
      return;
    }

    let decoded: DecodedMessage;
    try {
      decoded = decodeMessage(message);
    } catch (error) {
      if (isGppError(error)) {
        if (error.code === "PROTOCOL_VIOLATION") {
          state.malformedFrames += 1;
          if (state.malformedFrames >= budgets.malformedFrames) {
            fail(
              state,
              new GppError("PROTOCOL_VIOLATION", "too many malformed frames", {
                ...(error.ref === undefined ? {} : { ref: error.ref }),
              }),
            );
            return;
          }
          sendGppError(state, error);
          return;
        }
        if (error.code === "UNKNOWN_TYPE") {
          const budget = consumeBudget(state.unknownTypeWindow, budgets.unknownType);
          if (!budget.allowed) {
            fail(
              state,
              new GppError("PROTOCOL_VIOLATION", "too many unknown message types", {
                ...(error.ref === undefined ? {} : { ref: error.ref }),
              }),
            );
            return;
          }
          sendGppError(state, error);
          return;
        }
        const closeCode = ERROR_META[error.code].closeCode;
        if (closeCode === undefined) {
          sendGppError(state, error);
        } else {
          fail(state, error);
        }
        return;
      }
      logError("gpp_decode_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      sendError(state, "INTERNAL", "frame could not be processed");
      return;
    }

    const envelope = decoded.envelope;

    try {
      if (state.phase === "awaiting_hello" || state.phase === "authenticating") {
        if (envelope.type !== "hello") {
          fail(
            state,
            new GppError("PROTOCOL_VIOLATION", "the first message must be hello", {
              ref: envelope.id,
            }),
          );
          return;
        }
        await handleHello(state, envelope);
        return;
      }

      if (envelope.type === "hello") {
        fail(
          state,
          new GppError("PROTOCOL_VIOLATION", "a connection accepts exactly one hello", {
            ref: envelope.id,
          }),
        );
        return;
      }

      if (state.phase !== "ready") return;

      switch (envelope.type) {
        case "share":
          await handleShare(state, envelope);
          return;
        case "hashrate":
          handleHashrate(state, envelope);
          return;
        case "ping":
          handlePing(state, envelope);
          return;
        case "pong":
          state.lastSeenAt = now();
          return;
        case "close":
          handleClientClose(state, envelope);
          return;
        case "error":
          log("gpp_client_error", {
            sessionId: state.sessionId ?? "",
            code: envelope.payload.code,
          });
          return;
        default:
          fail(
            state,
            new GppError("PROTOCOL_VIOLATION", `${envelope.type} is pool-to-miner only`, {
              ref: envelope.id,
            }),
          );
      }
    } catch (error) {
      logError("gpp_message_failed", {
        sessionId: state.sessionId,
        type: envelope.type,
        error: error instanceof Error ? error.message : String(error),
      });
      if (state.phase !== "closed") {
        sendError(state, "INTERNAL", "message could not be processed", {
          ref: envelope.id,
        });
      }
    }
  }

  const websocket: WebSocketHandler<GppSocketData> = {
    data: {} as GppSocketData,
    // MessagePack is already compact; compression must never be negotiated.
    perMessageDeflate: false,
    // Enforce the absolute envelope cap while the transport accumulates a
    // message, before the gateway allocates the whole buffer.
    maxPayloadLength: MAX_FRAME_BYTES,
    open(ws) {
      const state = ws.data.state;
      state.ws = ws;
      state.lastSeenAt = now();
      connections.add(state);
      state.handshakeTimer = setTimeout(() => {
        if (state.phase === "awaiting_hello") {
          fail(state, new GppError("AUTH_REQUIRED", "no hello within the handshake timeout"));
        }
      }, handshakeTimeoutMs);
      log("gpp_connection_open", { connections: connections.size });
    },
    message(ws, message) {
      return onMessage(ws, message);
    },
    pong(ws) {
      ws.data.state.lastSeenAt = now();
    },
    close(ws, code, reason) {
      const state = ws.data.state;
      clearTimers(state);
      state.phase = "closed";
      if (state.resumeToken !== null) {
        // The token is valid for five minutes after the connection closes, not
        // five minutes after it was issued.
        resumeTokens.extendOnClose(state.resumeToken);
      }
      connections.delete(state);
      forgetGatewayIfIdle();
      if (
        state.userId !== null &&
        state.rigId !== null &&
        liveByUser.get(`${state.userId}:${state.rigId}:${state.lane}`) === state
      ) {
        liveByUser.delete(`${state.userId}:${state.rigId}:${state.lane}`);
      }
      log("gpp_connection_closed", {
        sessionId: state.sessionId ?? "",
        code,
        reason: reason.slice(0, 64),
      });
    },
    error(error, ws) {
      logError("gpp_socket_error", {
        sessionId: ws.data.state.sessionId,
        error: error.message,
      });
    },
  };

  async function handleUpgrade(
    request: Request,
    server: Server<GppSocketData>,
  ): Promise<Response | undefined> {
    // Admission runs before any session state allocation or origin work.
    const admitted = await admit("ip", admissionIp(request));
    if (!admitted.allowed) {
      const retryAfter = Math.max(1, Math.ceil(admitted.retryAfterMs / 1_000));
      return new Response(
        admitted.unavailable
          ? "Handshake admission storage is unavailable"
          : "Handshake rate limit exceeded",
        {
          status: admitted.unavailable ? 503 : 429,
          headers: { "Retry-After": String(retryAfter) },
        },
      );
    }

    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.includes(origin)) {
      return new Response("Origin is not allowed for GPP/1", { status: 403 });
    }

    const offered = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const headers: Record<string, string> = {};
    if (offered.includes("gpp.v1")) {
      headers["Sec-WebSocket-Protocol"] = "gpp.v1";
    }

    const state = createState(now);
    try {
      const upgraded = server.upgrade(request, { data: { state }, headers });
      if (!upgraded) {
        return new Response("WebSocket upgrade failed", { status: 400 });
      }
      return undefined;
    } catch (error) {
      logError("gpp_upgrade_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return new Response("WebSocket upgrade failed", { status: 400 });
    }
  }

  function closeUser(userId: string): number {
    let closed = 0;
    for (const state of [...connections]) {
      if (state.userId !== userId || state.phase === "closed") continue;
      fail(
        state,
        new GppError("AUTH_FORBIDDEN", "this account is not permitted to mine", {
          closeCode: 4001,
        }),
      );
      closed += 1;
    }
    return closed;
  }

  function closeRig(rigId: string): number {
    let closed = 0;
    for (const state of [...connections]) {
      if (state.rigId !== rigId || state.phase !== "ready") continue;
      fail(state, new GppError("AUTH_INVALID", "this rig credential is no longer valid"));
      closed += 1;
    }
    return closed;
  }

  function stats(): MiningGatewayStats {
    let sessions = 0;
    let pendingShares = 0;
    for (const state of connections) {
      if (state.phase === "ready") sessions += 1;
      pendingShares += state.pendingShares.size;
    }
    return { sessions, sharesReceived, pendingShares, backpressureEvents };
  }

  function closeAll(): void {
    for (const state of [...connections]) {
      if (state.phase === "ready" && state.currentJobId !== null) {
        state.cancelledJobId = state.currentJobId;
        state.cancelledJobReason = "draining";
        sendEnvelope(state, "job_cancel", {
          jobId: state.currentJobId,
          reason: "draining",
        });
        state.currentJobId = null;
        state.currentJobDeadline = null;
        state.currentJobEpoch = null;
      }
      fail(state, new GppError("SERVER_DRAINING", "pool is draining", { retryAfterMs: 5_000 }));
    }
  }

  if (refreshIntervalMs > 0) {
    // A drained gateway stays reusable: the timer is independent of sessions
    // and does no work when none are ready.
    const timer = setInterval(() => {
      void refreshSessions();
    }, refreshIntervalMs);
    timer.unref();
  }

  api = {
    websocket,
    handleUpgrade,
    refreshSessions,
    pollFinalVerdicts,
    closeUser,
    closeRig,
    stats,
    closeAll,
  };
  return api;
}
