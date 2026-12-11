/**
 * Stall doctor, ported from the pool-engine prototype as a pure state machine.
 *
 * The doctor decides *what* remedy to apply; line/plan/craft side effects stay
 * with the runtime adapter. Rungs are resolved here into typed
 * `DoctorRung` commands (`command` on the returned action) so the adapter
 * never re-implements the ladder: `fresh_line` calls the policy hook,
 * `step_back`/`decouple`/`plan` get their start nodes from the caller's live
 * view, and `decouple`/`plan` are skipped (resolved to `wait`) when the
 * decoupler or craft workers are unavailable.
 */
import type {
  DoctorAction,
  DoctorConfig,
  DoctorEpisode,
  DoctorRung,
  DoctorView,
  EnginePolicy,
  PolicyCandidate,
} from "./types.ts";

/** The prototype's `Policy`; the allocator uses `priority`, the doctor the rest. */
export type DoctorPolicy = EnginePolicy;

export const DEFAULT_DOCTOR: DoctorConfig = {
  minGain: 5,
  stallMs: 30 * 60_000,
  rungMs: 20 * 60_000,
  restMs: 30 * 60_000,
  stepBackDepth: 3,
  decoupleTries: 4,
  decoupleAncestors: 5,
  boost: 2,
  ladders: {
    root: ["root_search", "fresh_line", "wait"],
    coupled: ["decouple", "plan_decoupled", "wait"],
    stalled: ["plan", "step_back", "fresh_line", "wait"],
  },
};

/**
 * Live facts a rung needs that are not part of the policy view: the best
 * node id, its ancestors (nearest first), decoupled starts, fresh-line
 * candidates, and which optional hooks are wired.
 */
export interface DoctorRungContext {
  bestNode?: string | null;
  ancestors?: string[];
  decoupledStarts?: string[];
  candidates?: PolicyCandidate[];
  craftWorkers?: boolean;
  decoupler?: boolean;
}

const PLAN_STARTS = 3;

function wait(): DoctorRung {
  return { kind: "wait" };
}

/**
 * Resolve one rung into a pure command. A rung whose hook or start is missing
 * resolves to `wait`, matching the prototype's "skipped and logged" behavior.
 */
export function resolveRung(
  rung: string,
  view: DoctorView,
  policy: DoctorPolicy,
  config: DoctorConfig,
  context: DoctorRungContext = {},
): DoctorRung {
  switch (rung) {
    case "boost":
      return { kind: "boost", factor: config.boost };
    case "step_back":
      return context.bestNode ? { kind: "step_back", depth: config.stepBackDepth } : wait();
    case "fresh_line": {
      const start = policy.freshStart(view, context.candidates ?? []);
      return start === null ? wait() : { kind: "fresh_line", start };
    }
    case "root_search":
      return { kind: "root_search" };
    case "decouple": {
      if (!context.bestNode || context.craftWorkers !== true || context.decoupler !== true)
        return wait();
      const ancestors = (context.ancestors ?? []).slice(0, config.decoupleAncestors);
      const starts = [context.bestNode, ...ancestors];
      return { kind: "decouple", tries: config.decoupleTries, starts };
    }
    case "plan":
    case "plan_decoupled": {
      if (context.craftWorkers !== true) return wait();
      const starts = rung === "plan" && context.bestNode ? [context.bestNode] : [];
      for (const start of context.decoupledStarts ?? []) {
        if (starts.length >= PLAN_STARTS) break;
        if (!starts.includes(start)) starts.push(start);
      }
      return starts.length === 0 ? wait() : { kind: "plan", starts };
    }
    default:
      return wait();
  }
}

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
  context: DoctorRungContext = {},
): DoctorDecision {
  if (episode) {
    if (
      view.bestError !== null &&
      (episode.bestAtStart === null || view.bestError <= episode.bestAtStart - config.minGain)
    ) {
      return { episode: null, action: { kind: "improved", clearBoost: true } };
    }
    if (now - episode.rungAt < config.rungMs) {
      return { episode, action: { kind: "none" } };
    }
    const ladder = config.ladders[episode.cause] ?? ["wait"];
    const next = episode.rung + 1;
    if (next >= ladder.length) {
      if (now - episode.rungAt >= config.rungMs + config.restMs) {
        return { episode: null, action: { kind: "restart", clearBoost: true } };
      }
      return { episode, action: { kind: "exhausted" } };
    }
    const rung = ladder[next] ?? "wait";
    return {
      episode: { ...episode, rung: next, rungAt: now },
      action: {
        kind: "rung",
        rung,
        rungIndex: next,
        rungCount: ladder.length,
        command: resolveRung(rung, view, policy, config, context),
      },
    };
  }

  if (view.stalledMs === null || view.stalledMs < config.stallMs) {
    return { episode, action: { kind: "none" } };
  }
  const cause = policy.classify(view);
  const ladder = config.ladders[cause] ?? ["wait"];
  const rung = ladder[0] ?? "wait";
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
      rung,
      rungIndex: 0,
      rungCount: ladder.length,
      command: resolveRung(rung, view, policy, config, context),
    },
  };
}
