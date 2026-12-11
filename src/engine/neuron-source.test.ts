import { describe, expect, it } from "vitest";
import { ANN_BYTES } from "../protocol/constants.ts";
import type { EngineJobRequest } from "./job-source.ts";
import { NeuronJobSource } from "./neuron-source.ts";

const ROOT = new Uint8Array(ANN_BYTES);

function request(): EngineJobRequest {
  return {
    epoch: 243,
    identity: "A".repeat(60),
    userId: "user",
    rigId: "rig",
    lane: 0,
    anchorTick: 1_000,
    shiftLimit: 6,
    miningSeed: new Uint8Array(32),
    initialTick: 900,
    now: 1_000_000,
  };
}

describe("neuron parent source", () => {
  it("uses the provider root and a cut walk when the root is coupled", async () => {
    const client = {
      async rootAnn() {
        return {
          mode: "live" as const,
          identity: "A".repeat(60),
          epoch: 243,
          status: "ok" as const,
          annBytes: ANN_BYTES,
          annHex: Buffer.from(ROOT).toString("hex"),
          rootRecordScore: 4_000,
          rootRecordShift: 0,
        };
      },
      async tree() {
        return {
          notModified: false as const,
          data: { nodes: [] },
          etag: null,
          lastModified: null,
        };
      },
      async parentAnn() {
        throw new Error("not used");
      },
    };
    const scorer = {
      async annShape() {
        return { control: 0, output: 0, core: 1, cone: 0, readers: 1, coupled: true, free: 1022 };
      },
    };
    const source = new NeuronJobSource({ client: client as never, scorer: scorer as never });
    const selection = await source.parentFor(request());
    expect(selection?.parent).toMatchObject({ tick: 0, index: 0xffff_ffff, shift: 0 });
    expect(selection?.walk?.cut).toEqual([0, 1, 2]);
    expect(selection?.walk?.cutSteps).toBe(2);
  });
});
