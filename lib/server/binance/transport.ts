import "server-only";

import * as http from "node:http";
import * as https from "node:https";

import { serverConfig } from "../env/config";
import { log } from "../log/logger";

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface HttpRequestOptions {
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface HttpTransport {
  request(opts: HttpRequestOptions): Promise<HttpResponse>;
}

export interface WsLike {
  send(data: string): void;
  close(): void;
  /** `ping`/`pong` are protocol frames from the server, not JSON messages. */
  on(event: "open" | "message" | "close" | "error" | "ping" | "pong", cb: (data?: unknown) => void): void;
}

export interface WsTransport {
  connect(url: string): WsLike;
}

export class TransportTimeoutError extends Error {
  constructor(url: string) {
    super(`Transport timeout: ${url}`);
    this.name = "TransportTimeoutError";
  }
}

/** Network-level failure (DNS, reset, refused): no HTTP response was received. */
export class TransportNetworkError extends Error {
  constructor(url: string, cause?: unknown) {
    super(`Transport network error: ${url}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "TransportNetworkError";
  }
}

// Binance Demo/Live hosts close idle undici/fetch sockets after ~4 s; a fresh
// TLS handshake adds ~500 ms to every order/read. One pooled keep-alive agent
// per protocol keeps the connection warm between operator actions.
const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10_000, maxSockets: 64 });
const httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 10_000, maxSockets: 64 });

class FetchTransport implements HttpTransport {
  request(opts: HttpRequestOptions): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      let url: URL;
      try {
        url = new URL(opts.url);
      } catch (err) {
        fail(new TransportNetworkError(opts.url, err));
        return;
      }
      const client = url.protocol === "http:" ? http : https;
      const req = client.request(
        url,
        {
          method: opts.method,
          headers: opts.headers,
          agent: url.protocol === "http:" ? httpAgent : httpsAgent,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          });
          res.on("error", (err) => fail(new TransportNetworkError(opts.url, err)));
          res.on("end", () => {
            if (settled) return;
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (v == null) continue;
              headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
            }
            settled = true;
            resolve({
              status: res.statusCode ?? 0,
              headers,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.setTimeout(opts.timeoutMs, () => {
        req.destroy();
        fail(new TransportTimeoutError(opts.url));
      });
      req.on("error", (err) => {
        fail(err instanceof TransportTimeoutError ? err : new TransportNetworkError(opts.url, err));
      });
      if (opts.body != null) req.write(opts.body);
      req.end();
    });
  }
}

class NodeWsTransport implements WsTransport {
  connect(url: string): WsLike {
    // Loaded lazily so unit tests with fakes never need the ws package.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { WebSocket } = require("ws") as typeof import("ws");
    return new WebSocket(url) as unknown as WsLike;
  }
}

interface BrokerClients {
  http: HttpTransport;
  ws: WsTransport;
}

const defaults: BrokerClients = { http: new FetchTransport(), ws: new NodeWsTransport() };
let installed: BrokerClients | null = null;

/**
 * Dependency-injection seam for tests. Fakes are refused in production so the
 * real transport can never be swapped out there.
 */
export function installBrokerClients(clients: BrokerClients): void {
  const env = serverConfig().env;
  if (env === "production") {
    throw new Error(`installBrokerClients is forbidden when MAWS_ENV=${env}`);
  }
  log.debug("broker clients installed via DI seam");
  installed = clients;
}

export function resetBrokerClientsForTests(): void {
  installed = null;
}

export function brokerClients(): BrokerClients {
  return installed ?? defaults;
}
