import { RESUME_TOKEN_TTL_MS } from "../protocol/constants.ts";
import { resumeToken } from "../protocol/ids.ts";

export interface ResumeClientBinding {
  userId: string;
  rigId: string;
  clientName: string;
  clientPlatform: string;
  clientVersion: string;
}

export interface ResumeBinding extends ResumeClientBinding {
  sessionId: string;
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
    const token = resumeToken();
    const record: ResumeRecord = {
      ...binding,
      token,
      expiresAt: this.now() + RESUME_TOKEN_TTL_MS,
    };
    this.tokens.set(token, record);
    return record;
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
