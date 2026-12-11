import { describe, expect, it } from "vitest";
import type {
  QubicMove,
  QubicMoveResult,
  QubicMovesQuery,
  QubicPlannerScorer,
  QubicPlannerShape,
  QubicProbeQuery,
  QubicProbeRow,
} from "./planner.ts";
import {
  DEFAULT_QUBIC_PLANNER,
  QUBIC_INF,
  QubicPlanner,
  type QubicPlannerPayload,
  qubicRank,
} from "./planner.ts";

function moveKey(ann: string, moves: readonly QubicMove[]): string {
  return `${ann}|${moves.map(([slot, target]) => `${slot}:${target}`).join(",")}`;
}

function shapesOf(entries: Record<string, QubicPlannerShape>) {
  return (ann: string): QubicPlannerShape => {
    const shape = entries[ann];
    if (shape === undefined) throw new Error(`no scripted shape for ${ann}`);
    return shape;
  };
}

interface Script {
  shapes: Record<string, QubicPlannerShape>;
  /** Probe rows by parent ann; a missing parent probes as no improvements. */
  probe?: Record<string, QubicProbeRow[]>;
  /** Core results by `${ann}|slot:target`, or "rejected" for a worse child. */
  moves?: Record<string, QubicMoveResult | "rejected">;
}

class SyntheticScorer implements QubicPlannerScorer<string> {
  readonly probes: QubicProbeQuery<string>[] = [];
  readonly moveCalls: { ann: string; moves: readonly QubicMove[] }[] = [];
  readonly #probeRows: Record<string, QubicProbeRow[]>;
  readonly #moves: Record<string, QubicMoveResult | "rejected">;

  constructor(script: Script) {
    this.#probeRows = script.probe ?? {};
    this.#moves = script.moves ?? {};
  }

  async probe(query: QubicProbeQuery<string>): Promise<readonly QubicProbeRow[]> {
    this.probes.push(query);
    return this.#probeRows[query.ann] ?? [];
  }

  async moves(query: QubicMovesQuery<string>): Promise<QubicMoveResult> {
    this.moveCalls.push({ ann: query.ann, moves: query.moves });
    const scripted = this.#moves[moveKey(query.ann, query.moves)];
    if (scripted === undefined)
      throw new Error(`no scripted moves for ${moveKey(query.ann, query.moves)}`);
    if (scripted === "rejected") {
      return { error: 10_000, shift: 0, ann: `${query.ann}-rejected` };
    }
    return scripted;
  }
}

function planner(
  script: Script,
  options: Partial<{
    beam: number;
    width: number;
    depth: number;
    patience: number;
    freeWeight: number;
    threads: number;
    clock: () => number;
  }> = {},
): { planner: QubicPlanner<string>; scorer: SyntheticScorer } {
  const scorer = new SyntheticScorer(script);
  return {
    scorer,
    planner: new QubicPlanner<string>({
      scorer,
      shape: shapesOf(script.shapes),
      task: "task",
      clock: options.clock ?? (() => 0),
      ...options,
    }),
  };
}

const START: QubicPlannerPayload = { ann: "S", shift: 0, err: 1000 };

describe("qubic rank", () => {
  it("weights one shift above every plain error difference", () => {
    expect(qubicRank(50, 0)).toBe(50);
    expect(qubicRank(50, 1)).toBe(-99_950);
    expect(qubicRank(QUBIC_INF, 7)).toBe(1e12);
  });
});

describe("qubic planner", () => {
  it("returns an empty plan for a coupled start without touching the scorer", async () => {
    const { planner: instance, scorer } = planner({ shapes: { S: { coupled: true, free: 4 } } });
    const plan = await instance.plan("n", START, 1000);
    expect(plan).toEqual({ startNode: "n", steps: [], predicted: [] });
    expect(scorer.probes).toHaveLength(0);
    expect(scorer.moveCalls).toHaveLength(0);
  });

  it("returns an empty plan when no probe row improves the parent", async () => {
    const { planner: instance, scorer } = planner({
      shapes: { S: { coupled: false, free: 0 } },
      probe: {
        S: [
          { slot: 0, target: 1, error: 1000, shift: 0 },
          { slot: 1, target: 2, error: 1200, shift: 0 },
        ],
      },
    });
    const plan = await instance.plan("n", START, 1000);
    expect(plan.steps).toEqual([]);
    expect(scorer.moveCalls).toHaveLength(0);
    expect(scorer.probes).toHaveLength(1);
    expect(scorer.probes[0]?.slots).toBe("cone");
    expect(scorer.probes[0]).toMatchObject({
      task: "task",
      slots: "cone",
      readoutOnly: true,
    });
  });

  it("keeps the best target per cone slot, the width best slots, and confirms them on core", async () => {
    const { planner: instance, scorer } = planner(
      {
        shapes: {
          S: { coupled: false, free: 0 },
          B: { coupled: false, free: 0 },
          C: { coupled: false, free: 0 },
        },
        probe: {
          S: [
            { slot: 0, target: 1, error: 995, shift: 0 },
            { slot: 0, target: 2, error: 990, shift: 0 },
            { slot: 1, target: 3, error: 985, shift: 0 },
            { slot: 2, target: 4, error: 980, shift: 0 },
          ],
        },
        moves: {
          "S|1:3": { error: 985, shift: 0, ann: "B" },
          "S|2:4": { error: 980, shift: 0, ann: "C" },
        },
      },
      { width: 2, depth: 1 },
    );
    const plan = await instance.plan("n", START, 1000);
    expect(scorer.moveCalls).toEqual([
      { ann: "S", moves: [[2, 4]] },
      { ann: "S", moves: [[1, 3]] },
    ]);
    expect(plan.steps).toEqual([{ kind: "move", moves: [[2, 4]], predictedError: 980 }]);
    expect(plan.predicted).toEqual([980]);
  });

  it("drops a probe candidate core rates worse than its parent", async () => {
    const { planner: instance, scorer } = planner(
      {
        shapes: { S: { coupled: false, free: 0 } },
        probe: { S: [{ slot: 0, target: 1, error: 990, shift: 0 }] },
        moves: { "S|0:1": "rejected" },
      },
      { depth: 4 },
    );
    const plan = await instance.plan("n", START, 1000);
    expect(scorer.moveCalls).toHaveLength(1);
    expect(plan.steps).toEqual([]);
  });

  it("chains confirmed moves and predicts the scorer rank of each step", async () => {
    const { planner: instance, scorer } = planner(
      {
        shapes: {
          S: { coupled: false, free: 10 },
          A: { coupled: false, free: 5 },
          B: { coupled: false, free: 4 },
        },
        probe: {
          S: [{ slot: 0, target: 1, error: 100_000, shift: 0 }],
          A: [{ slot: 1, target: 2, error: 150_000, shift: 1 }],
        },
        moves: {
          "S|0:1": { error: 100_000, shift: 0, ann: "A" },
          "A|1:2": { error: 150_000, shift: 1, ann: "B" },
        },
      },
      { depth: 2 },
    );
    const plan = await instance.plan("n", { ann: "S", shift: 0, err: 200_000 }, 1000);
    expect(plan.steps.map((step) => step.moves)).toEqual([[[0, 1]], [[1, 2]]]);
    expect(plan.steps.every((step) => step.kind === "move")).toBe(true);
    expect(plan.predicted).toEqual([100_000, 50_000]);
    expect(scorer.moveCalls).toEqual([
      { ann: "S", moves: [[0, 1]] },
      { ann: "A", moves: [[1, 2]] },
    ]);
  });

  it("prefers a slightly worse child that leaves free neurons when freeWeight is set", async () => {
    const script: Script = {
      shapes: {
        S: { coupled: false, free: 10 },
        A: { coupled: false, free: 0 },
        B: { coupled: false, free: 100 },
      },
      probe: {
        S: [
          { slot: 0, target: 1, error: 990, shift: 0 },
          { slot: 1, target: 2, error: 995, shift: 0 },
        ],
      },
      moves: {
        "S|0:1": { error: 990, shift: 0, ann: "A" },
        "S|1:2": { error: 995, shift: 0, ann: "B" },
      },
    };
    const plain = await planner(script, { width: 2, beam: 1, depth: 1 }).planner.plan(
      "n",
      START,
      1000,
    );
    expect(plain.steps).toEqual([{ kind: "move", moves: [[0, 1]], predictedError: 990 }]);

    const weighted = await planner(script, {
      width: 2,
      beam: 1,
      depth: 1,
      freeWeight: 0.1,
    }).planner.plan("n", START, 1000);
    expect(weighted.steps).toEqual([{ kind: "move", moves: [[1, 2]], predictedError: 995 }]);
    expect(weighted.predicted).toEqual([995]);
  });

  it("stops after patience depths without a new best", async () => {
    const script: Script = {
      shapes: {
        S: { coupled: false, free: 0 },
        A: { coupled: false, free: 0 },
        Z: { coupled: false, free: 0 },
        W: { coupled: false, free: 0 },
        V: { coupled: false, free: 0 },
        U: { coupled: false, free: 0 },
        X: { coupled: false, free: 0 },
      },
      probe: {
        S: [
          { slot: 0, target: 1, error: 900, shift: 0 },
          { slot: 1, target: 2, error: 905, shift: 0 },
        ],
        Z: [{ slot: 0, target: 3, error: 902, shift: 0 }],
        W: [{ slot: 0, target: 4, error: 901, shift: 0 }],
        V: [{ slot: 0, target: 5, error: 900, shift: 0 }],
        U: [{ slot: 0, target: 6, error: 899, shift: 0 }],
      },
      moves: {
        "S|0:1": { error: 900, shift: 0, ann: "A" },
        "S|1:2": { error: 905, shift: 0, ann: "Z" },
        "Z|0:3": { error: 902, shift: 0, ann: "W" },
        "W|0:4": { error: 901, shift: 0, ann: "V" },
        "V|0:5": { error: 900, shift: 0, ann: "U" },
        "U|0:6": { error: 899, shift: 0, ann: "X" },
      },
    };
    const impatient = await planner(script, {
      width: 2,
      beam: 2,
      depth: 10,
      patience: 3,
    }).planner.plan("n", START, 1000);
    expect(impatient.predicted).toEqual([900]);
    expect(impatient.steps).toHaveLength(1);

    const patient = await planner(script, {
      width: 2,
      beam: 2,
      depth: 10,
      patience: 99,
    }).planner.plan("n", START, 1000);
    expect(patient.predicted).toEqual([905, 902, 901, 900, 899]);
  });

  it("deduplicates identical children within one depth", async () => {
    const { planner: instance, scorer } = planner(
      {
        shapes: { S: { coupled: false, free: 0 }, A: { coupled: false, free: 0 } },
        probe: {
          S: [
            { slot: 0, target: 1, error: 980, shift: 0 },
            { slot: 1, target: 2, error: 980, shift: 0 },
          ],
        },
        moves: {
          "S|0:1": { error: 980, shift: 0, ann: "A" },
          "S|1:2": { error: 980, shift: 0, ann: "A" },
        },
      },
      { width: 2, depth: 2 },
    );
    const plan = await instance.plan("n", START, 1000);
    expect(scorer.moveCalls).toHaveLength(2);
    expect(plan.steps).toHaveLength(1);
    expect(plan.predicted).toEqual([980]);
  });

  it("does not start another depth after the budget expires", async () => {
    let calls = 0;
    const clock = (): number => {
      calls += 1;
      return calls === 1 ? 0 : 5000;
    };
    const { planner: instance, scorer } = planner(
      {
        shapes: {
          S: { coupled: false, free: 0 },
          A: { coupled: false, free: 0 },
          B: { coupled: false, free: 0 },
        },
        probe: {
          S: [{ slot: 0, target: 1, error: 900, shift: 0 }],
          A: [{ slot: 0, target: 2, error: 800, shift: 0 }],
        },
        moves: {
          "S|0:1": { error: 900, shift: 0, ann: "A" },
          "A|0:2": { error: 800, shift: 0, ann: "B" },
        },
      },
      { depth: 10, clock },
    );
    const plan = await instance.plan("n", START, 1000);
    expect(plan.predicted).toEqual([900]);
    expect(scorer.probes.map((call) => call.ann)).toEqual(["S"]);
  });

  it("passes the configured thread count to the probe", async () => {
    const { planner: instance, scorer } = planner(
      { shapes: { S: { coupled: false, free: 0 } } },
      { threads: 7, depth: 1 },
    );
    await instance.plan("n", START, 1000);
    expect(scorer.probes[0]).toMatchObject({ readoutOnly: true, threads: 7 });
  });

  it("uses the prototype beam defaults", () => {
    expect(DEFAULT_QUBIC_PLANNER).toEqual({
      beam: 4,
      width: 6,
      depth: 40,
      patience: 3,
      freeWeight: 0,
    });
  });
});
