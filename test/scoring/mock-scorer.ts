import { pack } from "msgpackr";
import { decodeMessagePack } from "../../src/protocol/framing.ts";
import type { ScoreRequest } from "../../src/scoring/client.ts";

export interface MockCall {
  url: string;
  path: string;
  requests: ScoreRequest[];
}

export type MockHandler = (call: MockCall) => Response | Promise<Response>;

/** Mock scorer fetch that records decoded MessagePack requests. */
export class MockScorer {
  readonly calls: MockCall[] = [];
  handler: MockHandler;

  constructor(handler: MockHandler) {
    this.handler = handler;
  }

  readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    let requests: ScoreRequest[] = [];
    if (init?.body !== undefined) {
      const bytes =
        init.body instanceof Uint8Array
          ? init.body
          : new Uint8Array(await new Response(init.body).arrayBuffer());
      const decoded = decodeMessagePack(bytes) as Record<string, unknown>;
      if (path.endsWith("/v1/score-batch")) {
        requests = (decoded.requests as ScoreRequest[]) ?? [];
      } else if (path.endsWith("/v1/score")) {
        requests = [decoded as unknown as ScoreRequest];
      }
    }
    const call: MockCall = { url, path, requests };
    this.calls.push(call);
    return this.handler(call);
  };
}

export function msgpackResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(pack(body), {
    status,
    headers: { "Content-Type": "application/x-msgpack", ...headers },
  });
}

export function scoredBody(
  request: ScoreRequest,
  overrides: Partial<{
    score: number;
    shift: number;
    parentError: number | undefined;
    parentShift: number | undefined;
    rankingKey: number;
  }> = {},
): Record<string, unknown> {
  const score = overrides.score ?? 5_690;
  const shift = overrides.shift ?? 0;
  const rankingKey = overrides.rankingKey ?? (((0xffff - shift) << 16) | score) >>> 0;
  const body: Record<string, unknown> = {
    schema: 1,
    request_id: request.request_id,
    task_id: request.task.task_id,
    status: "scored",
    score,
    shift,
    ranking_key: rankingKey,
  };
  if (overrides.parentError !== undefined) body.parent_error = overrides.parentError;
  if (overrides.parentShift !== undefined) body.parent_shift = overrides.parentShift;
  return body;
}

export function scoredResponse(
  request: ScoreRequest,
  overrides: Partial<{
    score: number;
    shift: number;
    parentError: number | undefined;
    parentShift: number | undefined;
  }> = {},
): Response {
  return msgpackResponse(
    scoredBody(request, {
      parentError: 5_884,
      parentShift: 0,
      ...overrides,
    }),
  );
}

export function statusResponse(
  request: ScoreRequest,
  status: string,
  httpStatus = 200,
  code = status,
): Response {
  return msgpackResponse(
    {
      schema: 1,
      request_id: request.request_id,
      task_id: request.task.task_id,
      status,
      error: { code, message: `scorer reported ${status}` },
    },
    httpStatus,
  );
}
