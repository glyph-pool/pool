import { describe, expect, it } from "vitest";
import { DEFAULT_DOCTOR, type DoctorPolicy, doctorTick, resolveRung } from "./doctor.ts";
import type { DoctorConfig, DoctorEpisode, DoctorView } from "./types.ts";

const config: DoctorConfig = {
  minGain: 5,
  stallMs: 60_000,
  rungMs: 30_000,
  restMs: 30_000,
  stepBackDepth: 3,
  decoupleTries: 4,
  decoupleAncestors: 2,
  boost: 2,
  ladders: { coupled: ["decouple", "plan_decoupled", "wait"] },
};

const policy: DoctorPolicy = {
  classify: () => "coupled",
  freshStart: (live, candidates) =>
    candidates.find((candidate) => !live.lineStarts.includes(candidate.id))?.id ?? null,
  priority: (live) => live.priority,
};

function view(overrides: Partial<DoctorView> = {}): DoctorView {
  return {
    identity: "a",
    priority: 1,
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

function episode(overrides: Partial<DoctorEpisode> = {}): DoctorEpisode {
  return { cause: "coupled", rung: 0, rungAt: 0, startedAt: 0, bestAtStart: 100, ...overrides };
}

describe("engine doctor", () => {
  it("starts the cause ladder only after the stall threshold", () => {
    expect(doctorTick(view({ stalledMs: 10_000 }), null, 10_000, policy, config).action.kind).toBe(
      "none",
    );
    const decision = doctorTick(view({ stalledMs: 60_000 }), null, 60_000, policy, config, {
      bestNode: "best",
      craftWorkers: true,
      decoupler: true,
    });
    expect(decision.action).toMatchObject({ kind: "start", rung: "decouple", rungIndex: 0 });
    expect(decision.episode?.cause).toBe("coupled");
    expect(decision.action.command).toEqual({ kind: "decouple", tries: 4, starts: ["best"] });
  });

  it("ends the episode when the best improves by minGain and clears the boost", () => {
    expect(doctorTick(view({ bestError: 96 }), episode(), 10_000, policy, config).action.kind).toBe(
      "none",
    );
    const decision = doctorTick(view({ bestError: 95 }), episode(), 10_000, policy, config);
    expect(decision.action).toEqual({ kind: "improved", clearBoost: true });
    expect(decision.episode).toBeNull();
  });

  it("walks the ladder and resolves the policy's fresh_line start", () => {
    const ladderConfig: DoctorConfig = { ...config, ladders: { coupled: ["wait", "fresh_line"] } };
    const decision = doctorTick(
      view({ lineStarts: ["used"] }),
      episode(),
      30_000,
      policy,
      ladderConfig,
      {
        candidates: [
          { id: "used", error: 100, depth: 3 },
          { id: "fresh", error: 104, depth: 1 },
        ],
      },
    );
    expect(decision.action).toMatchObject({
      kind: "rung",
      rung: "fresh_line",
      command: { kind: "fresh_line", start: "fresh" },
    });
  });

  it("resolves plan and plan_decoupled rungs from the live starts", () => {
    expect(
      resolveRung("plan", view(), policy, config, {
        bestNode: "best",
        decoupledStarts: ["d1", "d2", "best"],
        craftWorkers: true,
      }),
    ).toEqual({ kind: "plan", starts: ["best", "d1", "d2"] });
    expect(
      resolveRung("plan_decoupled", view(), policy, config, {
        bestNode: "best",
        decoupledStarts: ["d1", "d2", "d3", "d4"],
        craftWorkers: true,
      }),
    ).toEqual({ kind: "plan", starts: ["d1", "d2", "d3"] });
    expect(
      resolveRung("plan_decoupled", view(), policy, config, { decoupledStarts: ["d1"] }),
    ).toEqual({
      kind: "wait",
    });
  });

  it("walks decouple starts from the best node and caps ancestors", () => {
    expect(
      resolveRung("decouple", view(), policy, config, {
        bestNode: "best",
        ancestors: ["a1", "a2", "a3"],
        craftWorkers: true,
        decoupler: true,
      }),
    ).toEqual({ kind: "decouple", tries: 4, starts: ["best", "a1", "a2"] });
    expect(
      resolveRung("decouple", view(), policy, config, { bestNode: "best", craftWorkers: true }),
    ).toEqual({
      kind: "wait",
    });
  });

  it("returns an explicit boost command", () => {
    expect(resolveRung("boost", view(), policy, DEFAULT_DOCTOR)).toEqual({
      kind: "boost",
      factor: 2,
    });
  });

  it("walks the ladder, then rests and restarts", () => {
    let current = episode();
    let decision = doctorTick(view(), current, 30_000, policy, config);
    expect(decision.action).toMatchObject({ kind: "rung", rung: "plan_decoupled", rungIndex: 1 });
    expect(decision.action.command).toEqual({ kind: "wait" });
    current = decision.episode!;
    decision = doctorTick(view(), current, 60_000, policy, config);
    expect(decision.action).toMatchObject({ kind: "rung", rung: "wait", rungIndex: 2 });
    current = decision.episode!;
    decision = doctorTick(view(), current, 90_000, policy, config);
    expect(decision.action.kind).toBe("exhausted");
    decision = doctorTick(view(), current, 120_000, policy, config);
    expect(decision.action).toEqual({ kind: "restart", clearBoost: true });
    expect(decision.episode).toBeNull();
  });

  it("falls back to a wait rung for an unknown cause", () => {
    const decision = doctorTick(
      view({ stalledMs: 60_000 }),
      null,
      60_000,
      { ...policy, classify: () => "other" },
      config,
    );
    expect(decision.action).toMatchObject({
      kind: "start",
      rung: "wait",
      command: { kind: "wait" },
    });
  });
});
