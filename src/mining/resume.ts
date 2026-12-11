import { RESUME_TOKEN_TTL_MS } from "../protocol/constants.ts";
import { resumeToken } from "../protocol/ids.ts";

/** Bound on live tokens so a reconnecting client cannot grow memory forever. */
export const MAX_RESUME_TOKENS = 10_000;

export interface ResumeClientBinding {
  userId: string;
  rigId: string;
  clientName: string;
  clientPlatform: string;
  clientVersion: string;
}

export interface ResumeBinding extends ResumeClientBinding {
  sessionId: string;
  lane: number;
  capabilities: string[];
}

export interface ResumeRecord extends ResumeBinding {
  token: string;
  expiresAt: number;
}

/**
 * In-memory single-use resume tokens. Binding includes the rig, user, session
 * and client identity, so a token presented by another client or user fails.
 * Redis-backed shared state is a deployment concern for later slices.
 */
export class ResumeTokenStore {
  private readonly tokens = new Map<string, ResumeRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(binding: ResumeBinding): ResumeRecord {
    if (this.tokens.size >= MAX_RESUME_TOKENS) {
      this.prune();
      while (this.tokens.size >= MAX_RESUME_TOKENS) {
        const oldest = this.tokens.keys().next();
        if (oldest.done) break;
        this.tokens.delete(oldest.value);
      }
    }
    const token = resumeToken();
    const record: ResumeRecord = {
      ...binding,
      token,
      expiresAt: this.now() + RESUME_TOKEN_TTL_MS,
    };
    this.tokens.set(token, record);
    return record;
  }

  /**
   * Starts the five-minute resume window at disconnect. A token issued long
   * before the connection drops would otherwise expire before it is usable.
   */
  extendOnClose(token: string, at: number = this.now()): void {
    const record = this.tokens.get(token);
    if (!record) return;
    record.expiresAt = at + RESUME_TOKEN_TTL_MS;
  }

  /** Consumes a token exactly once; returns null when any binding fails. */
  consume(token: string, binding: ResumeClientBinding): ResumeRecord | null {
    const record = this.tokens.get(token);
    if (!record) return null;
    this.tokens.delete(token);

    if (this.now() > record.expiresAt) return null;
    if (
      record.userId !== binding.userId ||
      record.rigId !== binding.rigId ||
      record.clientName !== binding.clientName ||
      record.clientPlatform !== binding.clientPlatform
    ) {
      return null;
    }
    return record;
  }

  /** Drops expired tokens; callers may run this from a sweep. */
  prune(): void {
    const now = this.now();
    for (const [token, record] of this.tokens) {
      if (now > record.expiresAt) {
        this.tokens.delete(token);
      }
    }
  }
}
