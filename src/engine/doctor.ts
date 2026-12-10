/**
 * Stall doctor, ported from the pool-engine prototype as a pure state machine.
 *
 * The doctor decides *what* remedy to apply; line/plan/craft side effects stay
 * with the runtime adapter. That keeps the ladder deterministic and testable.
 */
import type {
  DoctorAction,
  DoctorConfig,
  DoctorEpisode,
  DoctorView,
} from "./types.ts";

export interface DoctorPolicy {
  classify(view: DoctorView): string;
  freshStart(view: DoctorView, candidates: { id: string; error: number; depth: number }[]): string | null;
  priority(view: DoctorView): number;
}

export const DEFAULT_DOCTOR: DoctorConfig = {
  minGain: 5,
  stallMs: 30 * 60_000,
  rungMs: 20 * 60_000,
  restMs: 30 * 60_000,
  stepBackDepth: 3,
  decoupleTries: 4,
  boost: 2,
  ladders: {
    root: ["root_search", "fresh_line", "wait"],
    coupled: ["decouple", "plan_decoupled", "wait"],
    stalled: ["plan", "step_back", "fresh_line", "wait"],
  },
};

export interface DoctorDecision {
  episode: DoctorEpisode | null;
  action: DoctorAction;
}

export function doctorTick(
  view: DoctorView,
  episode: DoctorEpisode | null,
  now: number,
  policy: DoctorPolicy,
  config: DoctorConfig = DEFAULT_DOCTOR,
): DoctorDecision {
  if (episode) {
    if (
      view.bestError !== null &&
      (episode.bestAtStart === null || view.bestError <= episode.bestAtStart - config.minGain)
    ) {
      return { episode: null, action: { kind: "improved" } };
    }
    if (now - episode.rungAt < config.rungMs) {
      return { episode, action: { kind: "none" } };
    }
    const ladder = config.ladders[episode.cause] ?? ["wait"];
    const next = episode.rung + 1;
    if (next >= ladder.length) {
      if (now - episode.rungAt >= config.rungMs + config.restMs) {
        return { episode: null, action: { kind: "restart" } };
      }
      return { episode, action: { kind: "exhausted" } };
    }
    return {
      episode: { ...episode, rung: next, rungAt: now },
      action: {
        kind: "rung",
        rung: ladder[next] ?? "wait",
        rungIndex: next,
        rungCount: ladder.length,
      },
    };
  }

  if (view.stalledMs === null || view.stalledMs < config.stallMs) {
    return { episode, action: { kind: "none" } };
  }
  const cause = policy.classify(view);
  const ladder = config.ladders[cause] ?? ["wait"];
  const started: DoctorEpisode = {
    cause,
    rung: 0,
    rungAt: now,
    startedAt: now,
    bestAtStart: view.bestError,
  };
  return {
    episode: started,
    action: {
      kind: "start",
      rung: ladder[0] ?? "wait",
      rungIndex: 0,
      rungCount: ladder.length,
    },
  };
}
