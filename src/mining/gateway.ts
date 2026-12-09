import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { env } from "../config.ts";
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
  PayloadByType,
  PongPayload,
  SharePayload,
  VerdictPayload,
} from "../protocol/messages.ts";
import { authenticateRigToken, type RigIdentity } from "../rigs/index.ts";
import { bytesToHex, sha256, sha256Hex } from "./hash.ts";
import {
  assertServableJob,
  evaluateShareRating,
  isRootParent,
  MAX_SHIFT,
  miningJobToPayload,
} from "./job.ts";
import { type ResumeClientBinding, ResumeTokenStore } from "./resume.ts";
import {
  type MiningStore,
  miningStore,
  type RecordShareVerdict,
  type StoredShare,
  type StoredVerdict,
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

export interface MiningGatewayOptions {
  jobSource: JobSource;
  scorer?: ShareScorer;
  store?: MiningStore;
  authenticate?: (token: string) => Promise<RigIdentity | null>;
  resumeTokens?: ResumeTokenStore;
  heartbeat?: HeartbeatConfig;
  handshakeTimeoutMs?: number;
  allowedOrigins?: string[];
  maxInflightShares?: number;
  shareDeadlineGraceMs?: number;
  now?: () => number;
}

interface SessionState {
  ws: ServerWebSocket<GppSocketData> | null;
  phase: "awaiting_hello" | "ready" | "closed";
  userId: string | null;
  rigId: string | null;
  sessionId: string | null;
  negotiatedVersion: string | null;
  capabilities: Set<string>;
  clientIdentity: { name: string; platform: string; version: string } | null;
  lastHashrate: {
    sampledAt: number;
    windowMs: number;
    hashesPerSecond: string;
  } | null;
  epoch: EpochState | null;
  difficulty: MiningDifficulty | null;
  epochMiningSeed: Uint8Array | null;
  /** Provider task-data shift limit for the current snapshot. */
  shiftLimit: number | null;
  currentJobId: string | null;
  pendingShares: Set<string>;
  lastSeenAt: number;
  lastAppPingAt: number;
  pingNonce: number;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  timeoutTimer: ReturnType<typeof setInterval> | null;
}

export interface GppSocketData {
  state: SessionState;
}

export interface MiningGateway {
  websocket: WebSocketHandler<GppSocketData>;
  handleUpgrade(request: Request, server: Server<GppSocketData>): Response | undefined;
  closeAll(): void;
}

export function isMiningPath(pathname: string): boolean {
  return pathname === "/gpp/v1" || pathname === "/v1/ws";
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

function createState(now: () => number): SessionState {
  return {
    ws: null,
    phase: "awaiting_hello",
    userId: null,
    rigId: null,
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
    pendingShares: new Set<string>(),
    lastSeenAt: now(),
    lastAppPingAt: 0,
    pingNonce: 0,
    handshakeTimer: null,
    heartbeatTimer: null,
    timeoutTimer: null,
  };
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
  const authenticate = options.authenticate ?? authenticateRigToken;
  const resumeTokens = options.resumeTokens ?? new ResumeTokenStore(options.now);
  const now = options.now ?? Date.now;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const maxInflightShares = Math.min(
    64,
    Math.max(1, options.maxInflightShares ?? DEFAULT_MAX_INFLIGHT_SHARES),
  );
  const shareDeadlineGraceMs = Math.min(
    30_000,
    Math.max(0, options.shareDeadlineGraceMs ?? DEFAULT_SHARE_DEADLINE_GRACE_MS),
  );
  const heartbeat: HeartbeatConfig = options.heartbeat ?? {
    intervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
    timeoutMs: DEFAULT_HEARTBEAT_TIMEOUT_MS,
  };
  const allowedOrigins = options.allowedOrigins ?? [env.WEB_ORIGIN, env.BETTER_AUTH_URL];
  const liveByUser = new Map<string, SessionState>();
  const connections = new Set<SessionState>();

  function sendEnvelope<T extends MessageType>(
    state: SessionState,
    type: T,
    payload: PayloadByType[T],
  ): void {
    const ws = state.ws;
    if (!ws || state.phase === "closed") return;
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
    clearTimers(state);
    connections.delete(state);
    if (state.userId !== null && liveByUser.get(state.userId) === state) {
      liveByUser.delete(state.userId);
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
    for (const stored of share.verdicts) {
      sendVerdictPayload(state, verdictPayloadFrom(stored, share.clientShareId, true));
    }
    return true;
  }

  async function sendCreditSnapshot(state: SessionState): Promise<void> {
    if (!state.userId || !state.epoch || !capabilityGranted(state, "gpp/credit-1")) return;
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

  async function pushSnapshot(state: SessionState): Promise<void> {
    if (!state.userId || !state.rigId) return;
    let snapshot: JobSnapshot;
    try {
      snapshot = await options.jobSource.snapshotFor({
        rigId: state.rigId,
        userId: state.userId,
      });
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

    state.epoch = snapshot.epoch;
    state.difficulty = snapshot.difficulty;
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
    state.epochMiningSeed = snapshot.epochMiningSeed ?? null;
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
      state.shiftLimit = snapshot.shiftLimit;
    } else {
      state.shiftLimit = null;
    }

    if (snapshot.job) {
      const job = snapshot.job;
      if (state.shiftLimit === null) {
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
      state.currentJobId = job.jobId;
    } else {
      state.currentJobId = null;
    }

    if (state.phase !== "ready") return;
    if (snapshot.epoch) sendEnvelope(state, "epoch", snapshot.epoch);
    if (snapshot.job) sendEnvelope(state, "job", miningJobToPayload(snapshot.job));
    if (snapshot.difficulty) {
      sendEnvelope(state, "difficulty", {
        pool: snapshot.difficulty.pool.toString(),
        network: snapshot.difficulty.network.toString(),
        effectiveFrom: snapshot.difficulty.effectiveFrom,
      });
    }
    await sendCreditSnapshot(state);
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
      clientName: client.name,
      clientPlatform: client.platform,
      clientVersion: client.version,
      capabilities: [...state.capabilities],
    }).token;
  }

  function installSession(state: SessionState, identity: RigIdentity, userId: string): void {
    const previous = liveByUser.get(userId);
    if (previous && previous !== state) {
      fail(previous, new GppError("SESSION_REPLACED", "another connection took over this session"));
    }
    state.userId = userId;
    state.rigId = identity.rigId;
    liveByUser.set(userId, state);
  }

  async function handleHello(
    state: SessionState,
    envelope: Extract<Envelope, { type: "hello" }>,
  ): Promise<void> {
    if (state.phase !== "awaiting_hello") {
      fail(state, new GppError("PROTOCOL_VIOLATION", "a connection accepts exactly one hello"));
      return;
    }
    const payload = envelope.payload;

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

    let identity: RigIdentity | null;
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
    if (state.phase !== "awaiting_hello") return;

    const requested = payload.capabilities;
    let granted: string[];
    let sessionId: string;
    let resumed = false;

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
      resumed = true;
      const previous = new Set(record.capabilities);
      granted = requested.filter(
        (capability) => POOL_CAPABILITY_SET[capability] === true && previous.has(capability),
      );
    } else {
      granted = requested.filter((capability) => POOL_CAPABILITY_SET[capability] === true);
      sessionId = ulid(now());
    }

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
    if (state.handshakeTimer !== null) {
      clearTimeout(state.handshakeTimer);
      state.handshakeTimer = null;
    }

    const resumeToken = issueResumeToken(state);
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
    if (resumed) await pushResumeReplay(state);
    await pushSnapshot(state);

    log("gpp_session_ready", {
      sessionId,
      rigId: identity.rigId,
      userId: identity.userId,
      resumed,
      version: negotiatedVersion,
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
      await recordAndSendVerdict(state, payload, nonce, {
        status: "stale",
        final: true,
        reasonCode: "JOB_CANCELLED",
      });
      return;
    }
    if (state.currentJobId !== job.jobId) {
      await recordAndSendVerdict(state, payload, nonce, {
        status: "stale",
        final: true,
        reasonCode: "JOB_STALE",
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
    if (nonce < job.nonce.min || nonce > job.nonce.max) {
      sendError(state, "NONCE_OUT_OF_RANGE", "nonce is outside the job's inclusive range", {
        ref: envelope.id,
      });
      return;
    }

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
      if (result.score < 0n) {
        throw new ShareInvalidError("scorer returned a negative score");
      }
      score = result.score;
      shift = result.shift;
      if (result.parent !== undefined) {
        if (result.parent.score < 0n) {
          throw new ShareInvalidError("scorer returned a negative parent score");
        }
        parentRating = result.parent;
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
    } else {
      sendError(
        state,
        "PROVIDER_UNAVAILABLE",
        "provider submission is not wired; the accepted share is pending",
        { ref: envelope.id, retryAfterMs: 5_000 },
      );
    }
    await sendCreditSnapshot(state);
  }

  async function handleShare(
    state: SessionState,
    envelope: Extract<Envelope, { type: "share" }>,
  ): Promise<void> {
    if (state.pendingShares.size >= maxInflightShares) {
      sendError(state, "BACKPRESSURE", "in-flight share window is full", {
        ref: envelope.id,
        retryAfterMs: 250,
      });
      return;
    }
    const shareId = envelope.payload.shareId;
    if (state.pendingShares.has(shareId)) {
      sendError(state, "BACKPRESSURE", "share is already in flight", {
        ref: envelope.id,
        retryAfterMs: 100,
      });
      return;
    }
    state.pendingShares.add(shareId);
    try {
      await processShare(state, envelope);
    } finally {
      state.pendingShares.delete(shareId);
    }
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
    state.lastHashrate = {
      sampledAt: envelope.payload.sampledAt,
      windowMs: envelope.payload.windowMs,
      hashesPerSecond: envelope.payload.hashesPerSecond,
    };
  }

  function handlePing(state: SessionState, envelope: Extract<Envelope, { type: "ping" }>): void {
    const current = now();
    if (current - state.lastAppPingAt < 1_000) {
      sendError(state, "RATE_LIMITED", "application pings are limited to one per second", {
        ref: envelope.id,
        retryAfterMs: 1_000,
      });
    } else {
      state.lastAppPingAt = current;
    }
    const pong: PongPayload = { nonce: envelope.payload.nonce, serverTime: current };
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
      if (state.phase === "awaiting_hello") {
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
      connections.delete(state);
      if (state.userId !== null && liveByUser.get(state.userId) === state) {
        liveByUser.delete(state.userId);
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

  function handleUpgrade(request: Request, server: Server<GppSocketData>): Response | undefined {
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

  function closeAll(): void {
    for (const state of [...connections]) {
      fail(state, new GppError("SERVER_DRAINING", "pool is draining"));
    }
  }

  return { websocket, handleUpgrade, closeAll };
}
