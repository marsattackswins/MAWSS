/**
 * One order-flow socket per stream set, with the life-cycle rules
 * Binance documents and this app promises:
 *
 * - **Routed path.** Order-flow market streams use the `/market` path, so the socket must use
 *   the routed `/market/ws/<name>` or `/market/stream?streams=…` form; an
 *   unrouted connection only receives Public (`@depth`) data (Connect:
 *   https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Connect).
 * - **Raw and combined messages.** A single `/market/ws/<name>` stream sends
 *   events directly; `/market/stream?streams=…` wraps them with their stream name.
 * - **24 h validity.** A single connection is valid for 24 hours, so the
 *   socket is renewed before that mark instead of being disconnected mid-panel.
 * - **1024 streams per connection.** Streams are chunked across connections.
 * - **10 incoming messages per second.** This client never sends more than the
 *   subscribe URL; it never writes to the socket.
 * - **Reconnect with backoff.** A dropped socket retries on an exponential
 *   backoff with jitter, alternating the primary/fallback host, and the status
 *   is reported as "stale" — never as live — while it is down.
 * - **Stale detection.** With no frame for `STALE_AFTER_MS` the status is
 *   "stale" so no view presents old values as live.
 * - **Zero cost when closed.** The socket exists only while at least one
 *   subscriber needs it; releasing the last one closes it and stops the
 *   health timer.
 */
import { BINANCE_FAPI_WS, BINANCE_FAPI_WS_FALLBACK } from "@/lib/market/binance-intervals";
import { visibilityTracker } from "@/lib/market/visibility";

export type OrderflowStatus = "idle" | "connecting" | "live" | "stale";

export type OrderflowFrame = { stream: string; data: unknown };

export type OrderflowHandler = (frame: OrderflowFrame) => void;

export const STALE_AFTER_MS = 5_000;
export const HEALTH_CHECK_MS = 1_000;
/** Binance disconnects a connection at its 24 h mark. */
export const CONNECTION_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Renew five minutes early so the panel never rides the disconnect. */
export const RENEW_BEFORE_MS = CONNECTION_LIFETIME_MS - 5 * 60 * 1000;
export const MAX_STREAMS_PER_CONNECTION = 1_024;
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 30_000;
export const STREAM_HOSTS: readonly string[] = [
  BINANCE_FAPI_WS,
  BINANCE_FAPI_WS_FALLBACK,
];

export const ALL_FORCE_ORDERS_STREAM = "!forceOrder@arr";

/** `<symbol>@aggTrade`, lowercase per Binance's stream naming. */
export function aggTradeStreamName(binanceSymbol: string): string {
  return `${binanceSymbol.toLowerCase()}@aggTrade`;
}

/** `<symbol>@forceOrder`, lowercase symbol per Binance's stream naming. */
export function forceOrderStreamName(binanceSymbol: string): string {
  return `${binanceSymbol.toLowerCase()}@forceOrder`;
}

function rawEventStreamName(payload: unknown): string | null {
  if (payload == null || typeof payload !== "object") return null;
  const event = payload as { e?: unknown; s?: unknown; o?: unknown };
  if (event.e === "aggTrade" && typeof event.s === "string") {
    return aggTradeStreamName(event.s);
  }
  if (event.e === "forceOrder" && event.o != null && typeof event.o === "object") {
    const order = event.o as { s?: unknown };
    if (typeof order.s === "string") return forceOrderStreamName(order.s);
  }
  return null;
}

/** Combined `/market` socket URL for a stream set on one host. */
export function orderflowSocketUrl(streams: readonly string[], host: string): string {
  const names = streams.filter(Boolean).sort();
  if (names.length === 1) return `${host}/market/ws/${names[0]}`;
  return `${host}/market/stream?streams=${names.join("/")}`;
}

/** Exponential backoff with deterministic jitter, capped. */
export function backoffDelayMs(attempt: number): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(6, Math.max(0, attempt)));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

export type OrderflowSocket = {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  close(): void;
};

/** Injectable environment so the life cycle is unit-testable without a browser. */
export type OrderflowStreamEnv = {
  now: () => number;
  open: (url: string) => OrderflowSocket | null;
};

function defaultEnv(): OrderflowStreamEnv {
  return {
    now: () => Date.now(),
    open: (url) => {
      if (typeof WebSocket === "undefined") return null;
      return new WebSocket(url) as unknown as OrderflowSocket;
    },
  };
}

export type SocketLogEntry = {
  at: number;
  event: "open" | "close" | "renew" | "reconnect" | "live" | "stale";
  detail: string;
};

const LOG_LIMIT = 40;

type Connection = {
  streams: string[];
  socket: OrderflowSocket | null;
  generation: number;
  attempt: number;
  lastFrameAt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
};

type StateReader = {
  isHidden: () => boolean;
};

const defaultStateReader: StateReader = {
  isHidden: () => visibilityTracker.isHidden(),
};

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export class OrderflowStreams {
  private readonly handlers = new Map<string, Set<OrderflowHandler>>();
  private connections: Connection[] = [];
  private currentKey = "";
  private status: OrderflowStatus = "idle";
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private readonly log: SocketLogEntry[] = [];
  private socketsOpened = 0;
  private reconnects = 0;
  private renewals = 0;

  constructor(
    private readonly env: OrderflowStreamEnv = defaultEnv(),
    private readonly state: StateReader = defaultStateReader,
  ) {}

  /** Subscribe to one stream name; the socket opens on the first subscriber. */
  subscribe(stream: string, handler: OrderflowHandler): () => void {
    if (!stream) return () => undefined;
    const existing = this.handlers.get(stream);
    if (existing) existing.add(handler);
    else this.handlers.set(stream, new Set([handler]));
    this.sync();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const handlers = this.handlers.get(stream);
      handlers?.delete(handler);
      if (handlers && handlers.size === 0) this.handlers.delete(stream);
      this.sync();
    };
  }

  getStatus(stream?: string): OrderflowStatus {
    if (stream && !this.handlers.has(stream)) return "idle";
    return this.status;
  }

  getDiagnostics(): {
    status: OrderflowStatus;
    streams: string[];
    openSockets: number;
    socketsOpened: number;
    reconnects: number;
    renewals: number;
    log: SocketLogEntry[];
  } {
    return {
      status: this.status,
      streams: [...this.handlers.keys()].sort(),
      openSockets: this.connections.filter((conn) => conn.socket != null).length,
      socketsOpened: this.socketsOpened,
      reconnects: this.reconnects,
      renewals: this.renewals,
      log: [...this.log],
    };
  }

  /** Test hook: close everything and forget the log, as a fresh page would. */
  reset(): void {
    this.closeAll();
    this.handlers.clear();
    this.currentKey = "";
    this.log.length = 0;
    this.socketsOpened = 0;
    this.reconnects = 0;
    this.renewals = 0;
    this.setStatus("idle");
  }

  private sync(): void {
    const streams = [...this.handlers.keys()].sort();
    const key = streams.join("/");
    if (key === this.currentKey) {
      if (streams.length === 0) this.setStatus("idle");
      return;
    }
    this.closeAll();
    this.currentKey = key;
    if (streams.length === 0) {
      this.setStatus("idle");
      return;
    }
    this.setStatus("connecting");
    for (const group of chunk(streams, MAX_STREAMS_PER_CONNECTION)) {
      const conn: Connection = {
        streams: group,
        socket: null,
        generation: 0,
        attempt: 0,
        lastFrameAt: this.env.now(),
        reconnectTimer: null,
        renewTimer: null,
        closed: false,
      };
      this.connections.push(conn);
      this.open(conn);
    }
    this.startHealth();
  }

  private open(conn: Connection): void {
    if (conn.closed) return;
    const host = STREAM_HOSTS[conn.attempt % STREAM_HOSTS.length] ?? STREAM_HOSTS[0];
    const url = orderflowSocketUrl(conn.streams, host ?? BINANCE_FAPI_WS);
    const socket = this.env.open(url);
    conn.generation += 1;
    const generation = conn.generation;
    if (!socket) {
      // No WebSocket in this environment (SSR): stay explicitly stale.
      this.note("stale", "no WebSocket in this environment");
      this.setStatus("stale");
      return;
    }
    conn.socket = socket;
    this.socketsOpened += 1;
    this.note("open", url);

    socket.onopen = () => {
      if (generation !== conn.generation || conn.closed) return;
      conn.lastFrameAt = this.env.now();
      this.scheduleRenewal(conn, generation);
      if (this.status !== "live") this.setStatus("connecting");
    };
    socket.onmessage = (event) => {
      if (generation !== conn.generation || conn.closed) return;
      if (this.onMessage(event.data)) conn.lastFrameAt = this.env.now();
    };
    socket.onerror = () => {
      if (generation !== conn.generation || conn.closed) return;
      // An error is evidence of trouble: stop presenting values as live
      // before the close handler owns the reconnect.
      this.setStatus("stale");
      try {
        socket.close();
      } catch {
        // The close handler below owns the reconnect.
      }
    };
    socket.onclose = () => {
      if (generation !== conn.generation || conn.closed) return;
      conn.socket = null;
      this.scheduleReconnect(conn);
    };
  }

  private onMessage(data: unknown): boolean {
    let payload: unknown = data;
    if (typeof data === "string") {
      try {
        payload = JSON.parse(data);
      } catch {
        return false;
      }
    }
    if (payload == null || typeof payload !== "object") return false;
    if (Array.isArray(payload)) {
      return this.dispatch(ALL_FORCE_ORDERS_STREAM, payload);
    }
    const envelope = payload as { stream?: unknown; data?: unknown };
    if ("stream" in envelope || "data" in envelope) {
      if (typeof envelope.stream !== "string" || !("data" in envelope)) return false;
      return this.dispatch(envelope.stream, envelope.data);
    }
    const rawStream = rawEventStreamName(payload);
    if (!rawStream) return false;
    let delivered = this.dispatch(rawStream, payload);
    if (rawStream.endsWith("@forceOrder")) {
      delivered = this.dispatch(ALL_FORCE_ORDERS_STREAM, payload) || delivered;
    }
    return delivered;
  }

  private dispatch(stream: string, frameData: unknown): boolean {
    const handlers = this.handlers.get(stream);
    if (!handlers || handlers.size === 0) return false;
    if (this.status !== "live") {
      this.note("live", stream);
      this.setStatus("live");
    }
    const frame: OrderflowFrame = { stream, data: frameData };
    // Listener isolation: one throwing view must not starve the others.
    for (const handler of [...handlers]) {
      try {
        handler(frame);
      } catch {
        /* ignore a failing consumer */
      }
    }
    return true;
  }

  private scheduleReconnect(conn: Connection): void {
    if (conn.closed) return;
    if (conn.reconnectTimer != null) return;
    const delay = backoffDelayMs(conn.attempt);
    conn.attempt += 1;
    this.reconnects += 1;
    this.note("reconnect", `attempt ${conn.attempt} in ${delay}ms`);
    this.setStatus("stale");
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      if (conn.closed) return;
      this.open(conn);
    }, delay);
  }

  private scheduleRenewal(conn: Connection, generation: number): void {
    if (conn.renewTimer != null) clearTimeout(conn.renewTimer);
    conn.renewTimer = setTimeout(() => {
      conn.renewTimer = null;
      if (generation !== conn.generation || conn.closed) return;
      this.renew(conn);
    }, RENEW_BEFORE_MS);
  }

  /** Planned recycle ahead of Binance's 24 h disconnect. */
  private renew(conn: Connection): void {
    if (conn.closed) return;
    this.renewals += 1;
    conn.attempt = 0;
    this.note("renew", "reconnecting before the 24h limit");
    this.setStatus("connecting");
    this.closeConnection(conn);
    this.open(conn);
  }

  private startHealth(): void {
    if (this.healthTimer != null) return;
    this.healthTimer = setInterval(() => this.healthCheck(), HEALTH_CHECK_MS);
  }

  private healthCheck(): void {
    if (this.connections.length === 0) {
      this.stopHealth();
      return;
    }
    // Background tabs throttle timers and frames: silence there is not
    // evidence of a dead stream, so staleness is only judged while visible.
    if (this.state.isHidden()) return;
    const now = this.env.now();
    let newest = 0;
    for (const conn of this.connections) newest = Math.max(newest, conn.lastFrameAt);
    const stale = now - newest > STALE_AFTER_MS;
    if (stale && this.status !== "stale") {
      this.note("stale", `no frame for ${Math.round(now - newest)}ms`);
      this.setStatus("stale");
    } else if (!stale && this.status === "stale") {
      this.note("live", "frames resumed");
      this.setStatus("live");
    }
  }

  private stopHealth(): void {
    if (this.healthTimer == null) return;
    clearInterval(this.healthTimer);
    this.healthTimer = null;
  }

  private closeConnection(conn: Connection): void {
    if (conn.socket) {
      const socket = conn.socket;
      conn.socket = null;
      conn.generation += 1;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        /* already gone */
      }
      this.note("close", conn.streams.join("/"));
    }
    if (conn.reconnectTimer != null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    if (conn.renewTimer != null) {
      clearTimeout(conn.renewTimer);
      conn.renewTimer = null;
    }
  }

  private closeAll(): void {
    for (const conn of this.connections) {
      conn.closed = true;
      this.closeConnection(conn);
    }
    this.connections = [];
    this.stopHealth();
  }

  private setStatus(status: OrderflowStatus): void {
    this.status = status;
  }

  private note(event: SocketLogEntry["event"], detail: string): void {
    this.log.push({ at: this.env.now(), event, detail });
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
  }
}

/** The app's single stream manager (browser only, inert on the server). */
export const orderflowStreams = new OrderflowStreams();

export type OrderflowDiagnostics = ReturnType<OrderflowStreams["getDiagnostics"]>;

declare global {
  interface Window {
    /** Dev/e2e read-only view of the order-flow sockets (never written by the app). */
    __mawsOrderflow?: () => OrderflowDiagnostics;
  }
}

if (typeof window !== "undefined" && process.env.NODE_ENV !== "production") {
  window.__mawsOrderflow = () => orderflowStreams.getDiagnostics();
}
