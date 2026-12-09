import type {
  AntAnchor,
  AntContext,
  AntRootAnn,
  AntSubmit,
  AntTaskData,
  Assignments,
  SolutionLookup,
} from "../../src/provider/index.ts";
import { loadFixture } from "../provider/fixtures.ts";
import {
  type MockRequest,
  type MockServer,
  sendJson,
  sendProblem,
  startMockServer,
} from "../provider/mock-server.ts";

export const TEST_IDENTITY = "AAODTQLNBNNVBHNMKJHSFQKYMNIDSITUXJKZBDEBMDTSVYAPPNAUVRKFTOMO";
export const TEST_PUBLIC_KEY = "YHWo4MZqc/OFh2rogbyUcj7drpqn9j93u0FJ1QgKUbo=";
export const TEST_SPECTRUM_DIGEST =
  "cd106e5dbebb9b1097396cc8aa8c087b01b897b8d766356d2c5f4aa7e0ab2a97";

export interface MockReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface MockSubmission {
  payload: AntSubmit;
  idempotencyKey: string | undefined;
  path: string;
}

export interface FixtureProvider {
  state: {
    context: AntContext;
    assignments: Assignments;
    anchor: AntAnchor;
    taskData: AntTaskData;
    rootAnn: AntRootAnn;
  };
  submissions: MockSubmission[];
  lookups: { dedupIds: string[] }[];
  submitReply: (payload: AntSubmit) => MockReply;
  lookupReply: (dedupIds: string[]) => MockReply;
  server: MockServer;
  close(): Promise<void>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function defaultAcceptedReply(payload: AntSubmit): MockReply {
  return {
    status: 200,
    body: {
      mode: "live",
      dedupId: `ant-${payload.nonce.slice(0, 16)}`,
      status: "accepted",
      verdict: "accepted",
      verdictCode: 0,
      epoch: payload.epoch,
      receivedTick: payload.anchorTick,
      hosted: true,
    },
  };
}

export function defaultLookupReply(dedupIds: string[]): MockReply {
  const solutions = dedupIds.map((dedupId) => ({
    dedupId,
    epoch: 243,
    identity: TEST_IDENTITY,
    source: "ant-direct" as const,
    seed: TEST_SPECTRUM_DIGEST,
    nonce: "0".repeat(64),
    status: "scored" as const,
    stagedAt: "2026-12-09T14:14:41.653524Z",
    onchain: null,
    computedScore: 4_100,
  }));
  return { status: 200, body: { count: solutions.length, solutions } satisfies SolutionLookup };
}

export async function startFixtureProvider(): Promise<FixtureProvider> {
  const state = {
    context: clone(loadFixture<AntContext>("context")),
    assignments: clone(loadFixture<Assignments>("assignments")),
    anchor: clone(loadFixture<AntAnchor>("anchor")),
    taskData: clone(loadFixture<AntTaskData>("task-data")),
    rootAnn: clone(loadFixture<AntRootAnn>("root-ann")),
  };

  const provider: Omit<FixtureProvider, "server" | "close"> & {
    server: MockServer;
    close: () => Promise<void>;
  } = {
    state,
    submissions: [],
    lookups: [],
    submitReply: defaultAcceptedReply,
    lookupReply: defaultLookupReply,
    server: undefined as unknown as MockServer,
    close: async () => {},
  };

  const handler = async (request: MockRequest, response: Parameters<typeof sendJson>[0]) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/v1/ant/context") {
      sendJson(response, 200, provider.state.context);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/pool/assignments") {
      sendJson(response, 200, provider.state.assignments);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/ant/anchor") {
      sendJson(response, 200, provider.state.anchor);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/ant/task-data") {
      sendJson(response, 200, provider.state.taskData);
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/v1/ant/roots/")) {
      const identity = decodeURIComponent(url.pathname.split("/")[4] ?? "");
      sendJson(response, 200, {
        ...provider.state.rootAnn,
        identity,
        epoch: provider.state.context.epoch,
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/ant/solutions/lookup") {
      const body = JSON.parse(request.body || "{}") as { dedupIds?: string[] };
      const dedupIds = body.dedupIds ?? [];
      provider.lookups.push({ dedupIds });
      const reply = provider.lookupReply(dedupIds);
      sendJson(response, reply.status, reply.body, reply.headers);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/ant/solutions") {
      const payload = JSON.parse(request.body) as AntSubmit;
      const header = request.headers["idempotency-key"];
      provider.submissions.push({
        payload,
        idempotencyKey: typeof header === "string" ? header : undefined,
        path: url.pathname,
      });
      const reply = provider.submitReply(payload);
      if (reply.status >= 400) {
        sendProblem(response, reply.status, "mock provider failure", reply.headers);
      } else {
        sendJson(response, reply.status, reply.body, reply.headers);
      }
      return;
    }
    sendProblem(response, 404, `unmocked path ${request.method} ${url.pathname}`);
  };

  provider.server = await startMockServer(handler);
  provider.close = async () => {
    await provider.server.close();
  };
  return provider as FixtureProvider;
}

export function setEpoch(state: FixtureProvider["state"], epoch: number): void {
  state.context.epoch = epoch;
  state.assignments.epoch = epoch;
  state.anchor.epoch = epoch;
  state.taskData.epoch = epoch;
  if (state.context.phase) state.context.phase.epoch = epoch;
}

export function setAnchor(
  state: FixtureProvider["state"],
  tick: number,
  digest = "ab".repeat(32),
): void {
  state.anchor.tick = tick;
  state.anchor.digest = digest;
  state.taskData.anchorTick = tick;
}

export function acceptedPayloads(provider: FixtureProvider): AntSubmit[] {
  return provider.submissions.map((submission) => submission.payload);
}
