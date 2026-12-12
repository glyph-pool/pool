import type { AntAnchor, AntContext, AntTaskData } from "../provider/contracts.ts";
import type {
  AnnShape,
  ScoreRequest,
  ScoreResult,
  ScorerCraftResult,
  ScorerHttpClient,
  ScorerMove,
  ScorerMoveResult,
  ScorerProbeRow,
} from "../scoring/client.ts";

/** The scorer surface the descent worker needs; the production client satisfies it. */
export type DescentScorer = Pick<
  ScorerHttpClient,
  "annShape" | "probe" | "moves" | "craft" | "score"
>;

export interface DescentTask {
  epoch: number;
  anchorTick: number;
  anchorDigest: Uint8Array;
  miningSeed: Uint8Array;
  targets: Uint8Array;
  shiftLimit: number;
  maxMutations: number;
  taskId: string;
  taskHash: Uint8Array;
  threshold: bigint;
}

export interface DescentParent {
  tick: number;
  index: number;
  score: number;
  shift: number;
  ann: Uint8Array;
}

export interface DescentDesign {
  kind: "cut" | "move" | "cutset";
  moves: readonly ScorerMove[];
  predictedError: number;
  predictedShift: number;
  note: string;
}

export interface DescentShape extends AnnShape {
  /** Slots whose source is the output inside the control closure. */
  readerSlots: readonly number[];
  /** Neuron ids in the control closure. */
  coreNeurons: ReadonlySet<number>;
  /** Neuron ids in the readout cone outside the core. */
  coneNeurons: ReadonlySet<number>;
}

export interface DescentProvider {
  context(): Promise<{ data: AntContext }>;
  assignments(): Promise<{ data: { seeds: readonly DescentSeed[] | null } }>;
  anchor(options: { tick: number }): Promise<AntAnchor>;
  taskData(tick: number): Promise<AntTaskData>;
  tree(identity: string): Promise<{ data: { nodes: readonly DescentTreeNode[] | null } }>;
  rootAnn(
    identity: string,
  ): Promise<{ annHex?: string; rootRecordScore?: number; rootRecordShift?: number }>;
  parentAnn(tick: number, index: number): Promise<{ status: string; annHex?: string }>;
  submitSolution(input: {
    epoch: number;
    identity: string;
    parentTick: number;
    parentIndex: number;
    anchorTick: number;
    claimedScore: number;
    nonce: string;
  }): Promise<{ dedupId: string; status: string; verdict?: string }>;
  getSolution(dedupId: string): Promise<{
    status: string;
    computedScore?: number;
    computedShift?: number;
    onchain?: { tick: number; index: number; committedSeenAt: string } | null;
    rejectReason?: string;
  }>;
}

export interface DescentSeed {
  identity: string;
  publicKey: string;
  live: boolean;
  shouldMineFor: boolean;
  priority: number;
}

export interface DescentTreeNode {
  selfTick: number;
  selfIndex: number;
  score: number;
  shift: number;
  childCount: number;
  depth: number;
}

export interface DescentAttempt {
  identity: string;
  epoch: number;
  anchorTick: number;
  parentTick: number;
  parentIndex: number;
  designKind: string;
  designHash: string;
  moves: readonly ScorerMove[];
  nonce: string;
  claimedScore: number;
  claimedShift: number;
  providerReference: string | null;
  providerStatus: string | null;
  providerVerdict: string | null;
  error: string | null;
}

export type {
  AntAnchor,
  AntContext,
  AntTaskData,
  ScoreRequest,
  ScoreResult,
  ScorerCraftResult,
  ScorerMove,
  ScorerMoveResult,
  ScorerProbeRow,
};
