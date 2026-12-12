import { describe, expect, it } from "vitest";
import { sha256 } from "./hash.ts";
import { createMemoryShareQueue, type ShareQueue, type ShareQueueTask } from "./share-queue.ts";
import {
  createShareQueueWorker,
  type ShareVerdictSink,
  type ShareWorkerStore,
} from "./share-worker.ts";
import type { RecordShareInput, StoredJob, StoredShare, StoredVerdict } from "./store.ts";
import {
  type MiningJob,
  ScorerUnavailableError,
  type ShareScorer,
  type ShareScoringInput,
} from "./types.ts";

const USER = "user-1";
const SESSION = "session-1";
const NOW = 1_700_000_000_000;

function makeJob(overrides: Partial<MiningJob> = {}): MiningJob {
  return {
    jobId: "job-1",
    epoch: 243,
    issuedAt: NOW - 1_000,
    deadline: NOW + 60_000,
    anchor: { tick: 93_225_924, digest: new Uint8Array(32).fill(7) },
    seed: new Uint8Array(32).fill(9),
    parent: {
      tick: 0,
      index: 4_294_967_295,
      score: 0n,
      shift: 0,
      ann: new Uint8Array(34_816).fill(3),
    },
    task: {
      topologyHash: new Uint8Array(32).fill(1),
      dataHash: new Uint8Array(32).fill(2),
      artifactUrl: "https://artifacts.example/gpp/v1/task.bin",
      artifactSha256: new Uint8Array(32).fill(4),
      sizeBytes: 1_024,
    },
    thresholds: { pool: 4_350n, network: 1_000_000n },
    nonce: { min: 0n, max: 255n },
    algorithm: { id: "bpp9000", version: "1.0.0" },
    ...overrides,
  };
}

function makeTask(overrides: Partial<ShareQueueTask> = {}): ShareQueueTask {
  return {
    sessionId: SESSION,
    userId: USER,
    jobId: "job-1",
    shareId: "share-1",
    nonce: "7",
    solution: Buffer.alloc(32, 5).toString("base64"),
    epochMiningSeed: Buffer.alloc(32, 6).toString("base64"),
    shiftLimit: 6,
    receivedAt: NOW,
    attempts: 0,
    ...overrides,
  };
}

function verdict(
  status: StoredVerdict["status"],
  final: boolean,
  reasonCode: string | null = null,
): StoredVerdict {
  return {
    id: `${status}-${final}`,
    stage: "pool",
    status,
    final,
    reasonCode,
    score: null,
    shift: null,
    credit: null,
    providerStatus: null,
    providerReference: null,
    duplicate: false,
    revision: 1,
    createdAt: new Date(NOW),
  };
}

class FakeStore implements ShareWorkerStore {
  jobs = new Map<string, StoredJob>();
  shares = new Map<string, StoredShare>();
  readonly recorded: RecordShareInput[] = [];

  async getJob(userId: string, jobId: string): Promise<StoredJob | null> {
    const stored = this.jobs.get(jobId);
    return stored && stored.userId === userId ? stored : null;
  }

  async findShareByClientId(userId: string, clientShareId: string): Promise<StoredShare | null> {
    for (const share of this.shares.values()) {
      if (share.userId === userId && share.clientShareId === clientShareId) return share;
    }
    return null;
  }

  async findShareBySolution(jobId: string, solutionHash: Uint8Array): Promise<StoredShare | null> {
    const digest = Buffer.from(solutionHash).toString("hex");
    for (const share of this.shares.values()) {
      if (share.jobId === jobId && Buffer.from(share.solutionHash).toString("hex") === digest) {
        return share;
      }
    }
    return null;
  }

  async recordShare(input: RecordShareInput): Promise<StoredShare> {
    for (const share of this.shares.values()) {
      if (share.userId === input.userId && share.clientShareId === input.clientShareId) {
        throw Object.assign(new Error("duplicate client share"), {
          code: "23505",
          constraint_name: "shares_user_client_unique",
        });
      }
    }
    for (const share of this.shares.values()) {
      if (
        share.jobId === input.jobId &&
        Buffer.from(share.solutionHash).equals(Buffer.from(sha256(input.solution)))
      ) {
        throw Object.assign(new Error("duplicate solution"), {
          code: "23505",
          constraint_name: "shares_job_solution_unique",
        });
      }
    }
    const stored: StoredShare = {
      id: `share-${this.shares.size + 1}`,
      jobId: input.jobId,
      userId: input.userId,
      clientShareId: input.clientShareId,
      nonce: input.nonce,
      solution: input.solution,
      solutionHash: sha256(input.solution),
      score: input.verdict.score ?? null,
      shift: input.verdict.shift ?? null,
      parentScore: input.verdict.parentScore ?? null,
      parentShift: input.verdict.parentShift ?? null,
      status: input.verdict.final ? input.verdict.status : "pending",
      final: input.verdict.final,
      receivedAt: input.receivedAt,
      verdicts: [
        verdict(input.verdict.status, input.verdict.final, input.verdict.reasonCode ?? null),
      ],
    };
    this.shares.set(stored.id, stored);
    this.recorded.push(input);
    return stored;
  }
}

interface DeliveredVerdict {
  shareId: string;
  duplicate: boolean;
  status: StoredVerdict["status"];
  reasonCode: string | null;
}

class FakeSink implements ShareVerdictSink {
  verdicts: DeliveredVerdict[] = [];
  rejections: Array<{ shareId: string; reasonCode: string }> = [];
  errors: Array<{ code: string; message: string }> = [];

  deliverShareVerdict(
    _sessionId: string,
    _userId: string,
    share: StoredShare,
    duplicate: boolean,
  ): boolean {
    for (const stored of share.verdicts) {
      this.verdicts.push({
        shareId: share.clientShareId,
        duplicate,
        status: stored.status,
        reasonCode: stored.reasonCode,
      });
    }
    return true;
  }

  deliverShareRejection(
    _sessionId: string,
    _userId: string,
    shareId: string,
    reasonCode: string,
  ): void {
    this.rejections.push({ shareId, reasonCode });
  }

  deliverShareError(_sessionId: string, _userId: string, code: string, message: string): void {
    this.errors.push({ code, message });
  }
}

class CountingScorer implements ShareScorer {
  calls: ShareScoringInput[] = [];

  async scoreShare(input: ShareScoringInput) {
    this.calls.push(input);
    return { score: 4_000n, shift: 0, parent: { score: 5_000n, shift: 0 } };
  }
}

class DownScorer implements ShareScorer {
  calls = 0;

  async scoreShare(): Promise<never> {
    this.calls += 1;
    throw new ScorerUnavailableError();
  }
}

function setup(options: { queue?: ShareQueue; scorer?: ShareScorer } = {}) {
  const store = new FakeStore();
  store.jobs.set("job-1", {
    job: makeJob(),
    userId: USER,
    epoch: { epoch: 243, phase: "mining", startsAt: NOW - 1_000, endsAt: NOW + 3_600_000 },
    payloadHash: "hash",
    cancelledAt: null,
    cancelReason: null,
    supersededAt: null,
    graceUntil: null,
  });
  const queue = options.queue ?? createMemoryShareQueue();
  const sink = new FakeSink();
  const scorer = options.scorer ?? new CountingScorer();
  const worker = createShareQueueWorker({
    queue,
    store,
    scorer,
    sink,
    shareDeadlineGraceMs: 2_000,
    retryDelayMs: 0,
    reclaimOnStart: false,
    now: () => NOW,
    log: () => {},
    logError: () => {},
  });
  return { store, queue, sink, scorer, worker };
}

describe("share queue worker", () => {
  it("scores a queued task and delivers the pool verdict", async () => {
    const { queue, sink, scorer, store, worker } = setup();
    await queue.enqueue(makeTask());

    expect(await worker.runOnce()).toBe(true);
    expect((scorer as CountingScorer).calls).toHaveLength(1);
    expect(sink.verdicts).toEqual([
      { shareId: "share-1", duplicate: false, status: "accepted", reasonCode: null },
    ]);
    expect(store.recorded).toHaveLength(1);
    expect(store.recorded[0]?.verdict).toMatchObject({ status: "accepted", final: false });
    expect((scorer as CountingScorer).calls[0]?.shiftLimit).toBe(6);
  });

  it("replays a duplicate task without scoring it twice", async () => {
    const { queue, sink, scorer, worker } = setup();
    const share = makeTask();
    await queue.enqueue(share);
    await queue.enqueue(share);

    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    expect((scorer as CountingScorer).calls).toHaveLength(1);
    expect(sink.verdicts.map((entry) => entry.duplicate)).toEqual([false, true]);
  });

  it("records an expired task as a stale deadline verdict", async () => {
    const { queue, sink, scorer, worker } = setup();
    await queue.enqueue(makeTask({ receivedAt: NOW + 60_000 + 2_001 }));

    expect(await worker.runOnce()).toBe(true);
    expect((scorer as CountingScorer).calls).toHaveLength(0);
    expect(sink.verdicts).toEqual([
      { shareId: "share-1", duplicate: false, status: "stale", reasonCode: "DEADLINE_PASSED" },
    ]);
  });

  it("records a cancelled job as stale with the mapped reason", async () => {
    const { store, queue, sink, worker } = setup();
    const stored = store.jobs.get("job-1") as StoredJob;
    store.jobs.set("job-1", {
      ...stored,
      cancelledAt: new Date(NOW),
      cancelReason: "epoch_closed",
    });
    await queue.enqueue(makeTask());

    expect(await worker.runOnce()).toBe(true);
    expect(sink.verdicts).toEqual([
      { shareId: "share-1", duplicate: false, status: "stale", reasonCode: "JOB_STALE" },
    ]);
  });

  it("rejects a second share with the same job+solution", async () => {
    const { store, queue, sink, worker } = setup();
    await queue.enqueue(makeTask({ shareId: "share-1" }));
    expect(await worker.runOnce()).toBe(true);

    await queue.enqueue(makeTask({ shareId: "share-2" }));
    expect(await worker.runOnce()).toBe(true);
    expect(sink.rejections).toEqual([{ shareId: "share-2", reasonCode: "SHARE_DUPLICATE" }]);
    expect(store.recorded).toHaveLength(1);
  });

  it("retries a scorer outage and dead-letters after the attempt cap", async () => {
    const scorer = new DownScorer();
    const { queue, sink, worker } = setup({ scorer });
    await queue.enqueue(makeTask());

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await worker.runOnce()).toBe(true);
    }
    expect(scorer.calls).toBe(5);
    expect(worker.stats()).toMatchObject({ deadLettered: 1, retried: 4 });
    expect(sink.errors).toEqual([
      {
        code: "SCORER_UNAVAILABLE",
        message: "scorer is unavailable; the share was not recorded",
      },
    ]);
    expect(await queue.depth()).toMatchObject({ ready: 0, processing: 0, dead: 1 });
  });
});
