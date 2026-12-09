import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

export interface MockRequest {
  method: string;
  path: string;
  url: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface MockServer {
  baseUrl: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

export type MockHandler = (request: MockRequest, response: ServerResponse) => void | Promise<void>;

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": "application/json",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

export function sendProblem(
  response: ServerResponse,
  status: number,
  detail: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": "application/problem+json",
    ...headers,
  });
  response.end(
    JSON.stringify({
      type: `https://provider.invalid/problems/${status}`,
      title: "Request failed",
      status,
      detail,
    }),
  );
}

export function sendEmpty(
  response: ServerResponse,
  status: number,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, headers);
  response.end();
}

export function startSse(response: ServerResponse, headers: Record<string, string> = {}): void {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    ...headers,
  });
  response.flushHeaders();
}

export async function startMockServer(handler: MockHandler): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const recorded: MockRequest = {
        method: request.method ?? "GET",
        path: url.pathname,
        url: url.toString(),
        query: url.searchParams,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);
      await handler(recorded, response);
    })().catch((error: unknown) => {
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "text/plain" });
        response.end(String(error));
      } else {
        response.destroy(error instanceof Error ? error : undefined);
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export function requestAt(requests: MockRequest[], index: number): MockRequest {
  const request = requests[index];
  if (!request) {
    throw new Error(`missing mock request at index ${index}`);
  }
  return request;
}

export function header(request: MockRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export function jsonBody<T>(request: MockRequest): T {
  return JSON.parse(request.body) as T;
}
