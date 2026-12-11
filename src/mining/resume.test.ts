import { describe, expect, it } from "vitest";
import { RESUME_TOKEN_TTL_MS } from "../protocol/constants.ts";
import { MAX_RESUME_TOKENS, type ResumeClientBinding, ResumeTokenStore } from "./resume.ts";

function binding(overrides: Partial<ResumeClientBinding> = {}): ResumeClientBinding {
  return {
    userId: "user-1",
    rigId: "rig-1",
    clientName: "glyph-tui",
    clientPlatform: "linux",
    clientVersion: "0.1.0",
    ...overrides,
  };
}

function issue(store: ResumeTokenStore, sessionId = "session-1") {
  return store.issue({ ...binding(), sessionId, lane: 0, capabilities: ["gpp/resume-1"] });
}

describe("resume token store", () => {
  it("consumes a token exactly once and keeps the session identity", () => {
    const store = new ResumeTokenStore();
    const record = issue(store);

    expect(store.consume(record.token, binding())).toMatchObject({
      sessionId: "session-1",
      userId: "user-1",
      rigId: "rig-1",
      capabilities: ["gpp/resume-1"],
    });
    expect(store.consume(record.token, binding())).toBeNull();
  });

  it("refuses a token presented by another user, rig, or client", () => {
    const mismatches: Partial<ResumeClientBinding>[] = [
      { userId: "user-2" },
      { rigId: "rig-2" },
      { clientName: "other-miner" },
      { clientPlatform: "windows" },
    ];
    for (const mismatch of mismatches) {
      const store = new ResumeTokenStore();
      const record = issue(store);
      expect(store.consume(record.token, binding(mismatch))).toBeNull();
    }
  });

  it("expires five minutes after issue", () => {
    let now = 1_000_000;
    const store = new ResumeTokenStore(() => now);
    const record = issue(store);

    now += RESUME_TOKEN_TTL_MS;
    expect(store.consume(record.token, binding())).not.toBeNull();

    const expired = issue(store, "session-2");
    now += RESUME_TOKEN_TTL_MS + 1;
    expect(store.consume(expired.token, binding())).toBeNull();
  });

  it("starts the five-minute window when the connection closes", () => {
    let now = 1_000_000;
    const store = new ResumeTokenStore(() => now);
    const record = issue(store);

    now += RESUME_TOKEN_TTL_MS * 4;
    store.extendOnClose(record.token);
    expect(store.consume(record.token, binding())).not.toBeNull();
  });

  it("drops expired tokens on prune without touching live ones", () => {
    let now = 1_000_000;
    const store = new ResumeTokenStore(() => now);
    const live = issue(store, "session-live");
    now += RESUME_TOKEN_TTL_MS + 1;
    const fresh = issue(store, "session-fresh");

    store.prune();
    expect(store.consume(live.token, binding())).toBeNull();
    expect(store.consume(fresh.token, binding())).not.toBeNull();
  });

  it("evicts the oldest token when the store reaches its capacity", () => {
    const store = new ResumeTokenStore();
    const oldest = issue(store, "session-0");
    let newest = oldest;
    for (let index = 1; index <= MAX_RESUME_TOKENS; index += 1) {
      newest = issue(store, `session-${index}`);
    }

    expect(store.consume(oldest.token, binding())).toBeNull();
    expect(store.consume(newest.token, binding())).toMatchObject({
      sessionId: `session-${MAX_RESUME_TOKENS}`,
    });
  });
});
