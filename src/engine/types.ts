/** Engine domain types shared by the allocator, doctor and walker. */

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
  /** Allocation class from the live seat ranking. */
  priority: number;
  /** Configured weight, multiplied by the doctor boost by the caller. */
  weight: number;
  lines: EngineLine[];
}

export interface EngineWorker {
  id: string;
  lane: string;
}

export interface DoctorView {
  identity: string;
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

export interface DoctorAction {
  kind:
    | "none"
    | "start"
    | "improved"
    | "rung"
    | "restart"
    | "exhausted"
    | "wait";
  rung?: string;
  rungIndex?: number;
  rungCount?: number;
}

export interface DoctorConfig {
  minGain: number;
  stallMs: number;
  rungMs: number;
  restMs: number;
  stepBackDepth: number;
  decoupleTries: number;
  boost: number;
  ladders: Record<string, string[]>;
}
