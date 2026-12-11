/** Engine domain types shared by the allocator, doctor and walker. */

/** A line is a walk from a node already on the chain, or a root search. */
export type LineKind = "walk" | "root";

/** Active lines are walked; exhausted lines await the doctor; retired lines are done. */
export type LineState = "active" | "retired" | "exhausted";

/**
 * The rig-visible parent of a line: exactly what a job must carry to extend
 * it. Adapters that can read a network derive this from the line's payload.
 */
export interface LineParent {
  /** Network bytes as hex, as the identity's own representation. */
  ann: string;
  /** The parent's achieved shift. */
  shift: number;
  /** The parent's claimed score, which the child must beat. */
  score: number;
}

export interface EngineLine {
  id: string;
  identity: string;
  kind: "walk" | "root";
  /** Current tip error; null means the line has no rated node yet. */
  tipError: number | null;
  createdAt: number;
}

export interface EngineIdentity {
  name: string;
  /**
   * Configured weight. The allocator multiplies it by the doctor boost carried
   * by the allocator's view; keep the raw configured value here.
   */
  weight: number;
  /** Live policy view; the allocator asks the policy for the priority class. */
  view: DoctorView;
  lines: EngineLine[];
}

export interface EngineWorker {
  id: string;
  lane: string;
}

/** Candidate start node handed to `EnginePolicy.freshStart`. */
export interface PolicyCandidate {
  id: string;
  error: number;
  depth: number;
}

/**
 * The engine's judgement calls, ported from the prototype's `Policy` hook.
 * Defaults are deliberately simple; Qubic's ranking policy implements the same
 * interface.
 */
export interface EnginePolicy {
  /** A stall cause for the doctor: a key of `DoctorConfig.ladders`. */
  classify(view: DoctorView): string;
  /** A node id to start a fresh line from, or null. */
  freshStart(view: DoctorView, candidates: PolicyCandidate[]): string | null;
  /** Allocation class: higher is served first. */
  priority(view: DoctorView): number;
}

export interface DoctorView {
  identity: string;
  /** Configured allocation class; the policy may raise it from live ranking. */
  priority: number;
  bestError: number | null;
  children: number;
  lines: number;
  lineStarts: string[];
  lastGainAt: number | null;
  decoupledState: "coupled" | "decoupled" | "unknown";
  stalledMs: number | null;
}

export interface DoctorEpisode {
  cause: string;
  rung: number;
  rungAt: number;
  startedAt: number;
  bestAtStart: number | null;
}

/** A pure rung command: what the adapter should do when the doctor picks it. */
export type DoctorRung =
  | { kind: "wait" }
  | { kind: "boost"; factor: number }
  | { kind: "step_back"; depth: number }
  | { kind: "fresh_line"; start: string }
  | { kind: "root_search" }
  | { kind: "decouple"; tries: number; starts: string[] }
  | { kind: "plan"; starts: string[] };

export interface DoctorAction {
  kind: "none" | "start" | "improved" | "rung" | "restart" | "exhausted" | "wait";
  rung?: string;
  rungIndex?: number;
  rungCount?: number;
  /** Resolved rung payload; absence means the rung had no effect. */
  command?: DoctorRung;
  /** The adapter should clear the identity's weight boost. */
  clearBoost?: boolean;
}

export interface DoctorConfig {
  minGain: number;
  stallMs: number;
  rungMs: number;
  restMs: number;
  stepBackDepth: number;
  decoupleTries: number;
  boost: number;
  /** Ancestors above the best node considered by the decouple rung. */
  decoupleAncestors: number;
  ladders: Record<string, string[]>;
}
