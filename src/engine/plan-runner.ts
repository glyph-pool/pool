/** Plan acceptance and execution, ported from `engine/plans.py`. */

import type { CraftQueue } from "./crafter.ts";
import type { Design, Planner } from "./planner.ts";
import { planFinal, planIsStashed } from "./planner.ts";
import type { DoctorRung } from "./types.ts";

export interface PlanRunnerNode {
  id: string;
  identity: string;
  error: number;
  payload: string;
}

export interface PlanRunnerStore {
  node(id: string): Promise<PlanRunnerNode | null>;
  bestNode(identity: string): Promise<PlanRunnerNode | null>;
  addPlan(input: {
    id: string;
    identity: string;
    start: string;
    steps: Design[];
    predicted: number[];
    final: number | null;
    state: string;
    note: string;
  }): Promise<void>;
  plans(state: string): Promise<
    {
      id: string;
      identity: string;
      start: string;
      steps: Design[];
      final: number | null;
      state: string;
    }[]
  >;
  setPlanState(id: string, state: string, note?: string): Promise<void>;
}

export interface PlanRunnerLines {
  add(identity: string, kind: "walk", start: string, note: string): Promise<unknown>;
}

export interface PlanRunnerOptions {
  budgetMs: number;
  minGain: number;
  execCap: number;
  replanAfterMs: number;
  /** Replay budget for a decouple-rung craft, mirroring the craft queue's. */
  craftBudgetMs: number;
  now(): number;
}

/** Designs for the doctor's decouple rung, ported from the prototype Decoupler. */
export interface PlanRunnerDecoupler<P> {
  designs(payload: P, limit: number): Design[];
}

export interface PlanRunnerOutcome {
  /** Plan requests accepted by the replan suppression. */
  planned: number;
  /** Node id of a child landed by the decouple rung, if any. */
  child: string | null;
}

export class PlanRunner<P> {
  readonly #planner: Planner<P>;
  readonly #crafts: CraftQueue<P>;
  readonly #decoupler: PlanRunnerDecoupler<P> | null;
  readonly #store: PlanRunnerStore;
  readonly #lines: PlanRunnerLines;
  readonly #options: PlanRunnerOptions;
  readonly #queue: { identity: string; node: string; why: string }[] = [];
  readonly #queued = new Set<string>();

  constructor(options: {
    planner: Planner<P>;
    crafts: CraftQueue<P>;
    store: PlanRunnerStore;
    lines: PlanRunnerLines;
    decoupler?: PlanRunnerDecoupler<P>;
    options?: Partial<PlanRunnerOptions>;
  }) {
    this.#planner = options.planner;
    this.#crafts = options.crafts;
    this.#decoupler = options.decoupler ?? null;
    this.#store = options.store;
    this.#lines = options.lines;
    this.#options = {
      budgetMs: 600_000,
      minGain: 3,
      execCap: 4,
      replanAfterMs: 6 * 3_600_000,
      craftBudgetMs: 240_000,
      now: Date.now,
      ...options.options,
    };
  }

  /**
   * Apply a doctor `plan` or `decouple` rung. Plan starts are queued through
   * the same replan suppression as `request`; a decouple crafts the decoupler's
   * designs from each start (best node first, then its ancestors) and starts a
   * walk line from the first landed child.
   */
  async runRung(identity: string, rung: DoctorRung, why: string): Promise<PlanRunnerOutcome> {
    if (rung.kind === "plan") {
      let planned = 0;
      for (const start of rung.starts) {
        if (await this.request(identity, start, why)) planned += 1;
      }
      return { planned, child: null };
    }
    if (rung.kind !== "decouple" || this.#decoupler === null || !this.#crafts.available) {
      return { planned: 0, child: null };
    }
    for (const start of rung.starts) {
      const node = await this.#store.node(start);
      if (!node) continue;
      const designs = this.#decoupler.designs(JSON.parse(node.payload) as P, rung.tries);
      for (const design of designs.slice(0, rung.tries)) {
        const child = await this.#crafts.craftChild(
          identity,
          { id: node.id, payload: node.payload, error: node.error },
          design,
          `${identity}-decouple`,
          8,
          this.#options.craftBudgetMs,
          "decoupled",
        );
        if (!child) continue;
        await this.#lines.add(
          identity,
          "walk",
          child.id,
          `decoupling child (${design.kind}: ${design.note ?? ""})`,
        );
        return { planned: 0, child: child.id };
      }
    }
    return { planned: 0, child: null };
  }

  async request(identity: string, nodeId: string, why: string): Promise<boolean> {
    if (this.#queued.has(nodeId)) return false;
    const plans = await this.#store.plans("stashed");
    if (plans.some((plan) => plan.start === nodeId)) return false;
    this.#queued.add(nodeId);
    this.#queue.push({ identity, node: nodeId, why });
    return true;
  }

  /** Plan every queued request, then execute stashed plans in final-error order. */
  async runOnce(): Promise<void> {
    const queue = this.#queue.splice(0);
    for (const request of queue) {
      this.#queued.delete(request.node);
      const node = await this.#store.node(request.node);
      if (!node) continue;
      const plan = this.#planner.plan(
        request.node,
        JSON.parse(node.payload) as P,
        this.#options.budgetMs,
      );
      const best = await this.#store.bestNode(request.identity);
      const final = planFinal(plan);
      const state =
        best !== null && planIsStashed(plan, best.error, this.#options.minGain)
          ? "stashed"
          : "no_gain";
      await this.#store.addPlan({
        id: `${request.identity}:${request.node}:${this.#options.now()}`,
        identity: request.identity,
        start: request.node,
        steps: plan.steps,
        predicted: plan.predicted,
        final,
        state,
        note: request.why,
      });
    }

    let running = 0;
    for (const plan of await this.#store.plans("stashed")) {
      if (running >= this.#options.execCap) break;
      const best = await this.#store.bestNode(plan.identity);
      if (best && plan.final !== null && plan.final > best.error - this.#options.minGain) {
        await this.#store.setPlanState(plan.id, "superseded");
        continue;
      }
      await this.#store.setPlanState(plan.id, "running");
      running += 1;
      await this.#execute(plan);
      running -= 1;
    }
  }

  async #execute(plan: {
    id: string;
    identity: string;
    start: string;
    steps: Design[];
  }): Promise<void> {
    let parent = await this.#store.node(plan.start);
    if (!parent) {
      await this.#store.setPlanState(plan.id, "stopped", "start node missing");
      return;
    }
    for (const [index, step] of plan.steps.entries()) {
      if (!this.#crafts.available) {
        await this.#store.setPlanState(plan.id, "stopped", "craft workers unavailable");
        return;
      }
      const child = await this.#crafts.craftChild(
        plan.identity,
        { id: parent.id, payload: parent.payload, error: parent.error },
        step,
        `${plan.identity}-plan${plan.id}`,
        5,
      );
      if (!child) {
        await this.#store.setPlanState(
          plan.id,
          "stopped",
          `step ${index + 1} could not be crafted`,
        );
        return;
      }
      const node = await this.#store.node(child.id);
      if (!node) {
        await this.#store.setPlanState(plan.id, "stopped", "crafted node missing");
        return;
      }
      parent = node;
    }
    await this.#store.setPlanState(plan.id, "done");
    if (parent.id !== plan.start) {
      await this.#lines.add(plan.identity, "walk", parent.id, `from plan ${plan.id}`);
    }
  }
}
