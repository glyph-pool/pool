import type { Server } from "bun";
import { type GppSocketData, isMiningPath, type MiningGateway } from "../mining/index.ts";

export type HttpFetch = (request: Request) => Response | Promise<Response>;

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.trim().toLowerCase() === "websocket";
}

/**
 * Dispatch GPP WebSocket upgrades before Hono, leaving ordinary HTTP (including
 * the `426 upgrade required` responses and `/v1/tasks/:sha256`) to the app.
 */
export function createServerFetch(
  httpFetch: HttpFetch,
  gateway: MiningGateway,
): (
  request: Request,
  server: Server<GppSocketData>,
) => Response | Promise<Response | undefined> | undefined {
  return (request, server) => {
    const url = new URL(request.url);
    if (isMiningPath(url.pathname) && isWebSocketUpgrade(request)) {
      return gateway.handleUpgrade(request, server);
    }
    return httpFetch(request);
  };
}
