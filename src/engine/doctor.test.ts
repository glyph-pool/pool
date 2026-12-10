import { describe, expect, it } from "vitest";
import { doctorTick, type DoctorPolicy } from "./doctor.ts";
import type { DoctorConfig, DoctorView } from "./types.ts";

const config: DoctorConfig = {
  minGain: 5,
  stallMs: 60_000,
  rungMs: 30_000,
  restMs: 30_000,
  stepBackDepth: 3,
  decoupleTries: 4,
  boost: 2,
  ladders: { coupled: ["decouple", "plan_decoupled", "wait"] },
};

const policy: DoctorPolicy = {
  classify: () => "coupled",
  freshStart: () => null,
  priority: () => 1,
};

function view(overrides: Partial<DoctorView> = {}): DoctorView {
  return {
    identity: "a",
    bestError: 100,
    children: 1,
    lines: 1,
    lineStarts: [],
    lastGainAt: 0,
    decoupledState: "coupled",
    stalledMs: 0,
    ...overrides,
  };
}

describe("engine doctor", () => {
  it("starts the cause ladder only after the stall threshold", () => {
    expect(doctorTick(view({ stalledMs: 10_000 }), null, 10_000, policy, config).action.kind).toBe("none");
    const decision = doctorTick(view({ stalledMs: 60_000 }), null, 60_000, policy, config);
    expect(decision.action).toMatchObject({ kind: "start", rung: "decouple", rungIndex: 0 });
    expect(decision.episode?.cause).toBe("coupled");
  });

  it("ends the episode when the best improves by minGain", () => {
    const episode = { cause: "coupled", rung: 0, rungAt: 0, startedAt: 0, bestAtStart: 100 };
    expect(doctorTick(view({ bestError: 96 }), episode, 10_000, policy, config).action.kind).toBe("none");
    expect(doctorTick(view({ bestError: 95 }), episode, 10_000, policy, config).action.kind).toBe("improved");
  });

  it("walks the ladder, then rests and restarts", () => {
    let episode: import("./types.ts").DoctorEpisode = { cause: "coupled", rung: 0, rungAt: 0, startedAt: 0, bestAtStart: 100 };
    let decision = doctorTick(view(), episode, 30_000, policy, config);
    expect(decision.action).toMatchObject({ kind: "rung", rung: "plan_decoupled", rungIndex: 1 });
    episode = decision.episode!;
    decision = doctorTick(view(), episode, 60_000, policy, config);
    expect(decision.action).toMatchObject({ kind: "rung", rung: "wait", rungIndex: 2 });
    episode = decision.episode!;
    decision = doctorTick(view(), episode, 90_000, policy, config);
    expect(decision.action.kind).toBe("exhausted");
    decision = doctorTick(view(), episode, 120_000, policy, config);
    expect(decision.action.kind).toBe("restart");
    expect(decision.episode).toBeNull();
  });
});
