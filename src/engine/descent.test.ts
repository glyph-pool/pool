import { describe, expect, it } from "vitest";
import { ANN_BYTES } from "../protocol/constants.ts";
import { EngineDescent } from "./descent.ts";

const IDENTITY = "A".repeat(60);
const SEED = "11".repeat(32);
const ANCHOR = "22".repeat(32);

function annHex(): string {
  const bytes = new Uint8Array(ANN_BYTES);
  const write = (slot: number, value: number) => {
    bytes[slot * 2] = value & 0xff;
    bytes[slot * 2 + 1] = value >> 8;
  };
  write(0, 0);
  write(1, 1);
  write(2, 2);
  return Buffer.from(bytes).toString("hex");
}

const ANN = annHex();

function client(submissions: unknown[]) {
  return {
    async assignments() {
      return {
        notModified: false as const,
        data: { seeds: [{ identity: IDENTITY, live: true, shouldMineFor: true }] },
      };
    },
    async context() {
      return {
        notModified: false as const,
        data: {
          epoch: 243,
          tick: 1_000,
          spectrumDigest: SEED,
          threshold: 4_350,
          advanceThreshold: 3_504,
          phase: { name: "mining" },
          populationThreshold: 1024,
        },
      };
    },
    async anchor() {
      return { status: "ok" as const, tick: 999, digest: ANCHOR, epoch: 243 };
    },
    async taskData() {
      return {
        valid: true,
        targets: "1".repeat(8_807),
        shiftLimit: 47,
        epoch: 243,
        tick: 999,
        anchorTick: 999,
      };
    },
    async tree() {
      return { notModified: false as const, data: { nodes: [] } };
    },
    async rootAnn() {
      return {
        status: "ok" as const,
        annHex: ANN,
        rootRecordScore: 500,
        rootRecordShift: 0,
        epoch: 243,
      };
    },
    async parentAnn() {
      throw new Error("not used");
    },
    async submitSolution(payload: unknown) {
      submissions.push(payload);
      return { status: "accepted", verdict: "accepted" };
    },
  };
}

function scorer() {
  return {
    async annShape() {
      return { control: 0, output: 1, core: 3, cone: 0, readers: 1, coupled: true, free: 1021 };
    },
    async probe(_options: unknown, input: { moves?: readonly { slot: number; target: number }[] }) {
      expect(input.moves?.some((move) => move.slot === 1 && move.target === 0)).toBe(true);
      return [{ slot: 1, target: 0, error: 100, shift: 0 }];
    },
    async moves() {
      return { error: 90, shift: 0, rankingKey: 90, ann: Buffer.from(ANN, "hex") };
    },
    async changes() {
      return [{ step: 0, index: 0, slot: 1, target: 0 }];
    },
    async score() {
      return { status: "scored", score: 90, shift: 0 };
    },
    async craft() {
      return { hits: [{ counter: 7n, k: 0 }], tries: 10n };
    },
  };
}

describe("engine descent", () => {
  it("decouples, crafts, replays and submits one child", async () => {
    const submissions: unknown[] = [];
    const descent = new EngineDescent({
      client: client(submissions) as never,
      scorer: scorer() as never,
      maxIdentities: 1,
      now: () => 1_000,
      craftBudgetMs: 100,
    });
    const result = await descent.step(IDENTITY);
    expect(result).toBe("submitted");
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      identity: IDENTITY,
      epoch: 243,
      parentTick: 0,
      parentIndex: 0xffff_ffff,
      claimedScore: 90,
    });
    expect((submissions[0] as { nonce: string }).nonce).toMatch(/^[0-9a-f]{64}$/);
  });
});
