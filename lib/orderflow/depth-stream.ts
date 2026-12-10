/**
 * The DOM ladder's own socket.
 *
 * Partial book depth lives on Binance's routed public endpoint (the URL path is
 * `/public`), not the `/market` one the order-flow tape uses: the
 * stream-to-endpoint mapping is per stream family
 * (Connect: https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Connect,
 * partial depth: .../Partial-Book-Depth-Streams). An unrouted or /market socket
 * would connect and then stay silent.
 *
 * It is a separate manager from `./streams` on purpose: the DOM panel opens and
 * closes on its own, and one panel's socket must never keep another's alive.
 * Same life-cycle rules as the tape, though — open on the first subscriber,
 * close on the last, backoff with jitter, an explicit `stale` state after a
 * quiet spell, and a renewal before Binance's 24-hour cut-off. Nothing here ever
 * writes to the socket.
 */
import { BINANCE_FAPI_WS, BINANCE_FAPI_WS_FALLBACK } from "@/lib/market/binance-intervals";
import {
  backoffDelayMs,
  CONNECTION_LIFETIME_MS,
  RENEW_BEFORE_MS,
  STALE_AFTER_MS,
  type OrderflowSocket,
  type OrderflowStreamEnv,
} from "./streams";

export type DepthStatus = "idle" | "connecting" | "live" | "stale";

export type DepthFrame = { stream: string; data: unknown };
export type DepthHandler = (frame: DepthFrame) => void;

export type DepthLevels = 5 | 10 | 20;
export type DepthSpeed = "100ms" | "250ms" | "500ms";

/** The defaults the panel ships with: the deepest partial book, fastest speed. */
export const DEFAULT_DEPTH_LEVELS: DepthLevels = 20;
export const DEFAULT_DEPTH_SPEED: DepthSpeed = "100ms";

export const DEPTH_HOSTS: readonly string[] = [BINANCE_FAPI_WS, BINANCE_FAPI_WS_FALLBACK];

/**
 * `<symbol>@depth<levels>@<speed>` — lowercase symbol per Binance's naming.
 * (`<symbol>@depth<levels>` also exists; we always pin the speed so the panel
 * label can say what it is showing.)
 */
export function partialDepthStreamName(
  binanceSymbol: string,
  levels: DepthLevels = DEFAULT_DEPTH_LEVELS,
  speed: DepthSpeed = DEFAULT_DEPTH_SPEED,
): string {
  return `${binanceSymbol.toLowerCase()}@depth${levels}@${speed}`;
}

/** Routed `/public` URL for one partial-depth stream. */
export function partialDepthSocketUrl(stream: string, host: string): string {
  return `${host}/public/ws/${stream}`;
}

function defaultEnv(): OrderflowStreamEnv {
  return {
    now: () => Date.now(),
    open: (url) => {
      if (typeof WebSocket === "undefined") return null;
      return new WebSocket(url) as unknown as OrderflowSocket;
    },
  };
}

type Connection = {
  stream: string;
  socket: OrderflowSocket | null;
  attempt: number;
  lastFrameAt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setTimeout> | null;
  status: DepthStatus;
  closed: boolean;
};

const LOG_LIMIT = 20;

type DepthLogEntry = { at: number; event: string; detail: string };

export class DepthStreams {
  private readonly handlers = new Map<string, Set<DepthHandler>>();
  private readonly connections = new Map<string, Connection>();
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private readonly log: DepthLogEntry[] = [];

  constructor(private readonly env: OrderflowStreamEnv = defaultEnv()) {}

  subscribe(stream: string, handler: DepthHandler): () => void {
    if (!stream) return () => undefined;
    const existing = this.handlers.get(stream);
    if (existing) existing.add(handler);
    else this.handlers.set(stream, new Set([handler]));
    if (!existing) this.open(stream);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const set = this.handlers.get(stream);
      set?.delete(handler);
      if (set && set.size === 0) {
        this.handlers.delete(stream);
        this.close(stream);
      }
    };
  }

  getStatus(stream: string): DepthStatus {
    if (!this.handlers.has(stream)) return "idle";
    return this.connections.get(stream)?.status ?? "idle";
  }

  /** Open sockets right now — the e2e "closed = zero sockets" assertion. */
  openSockets(): number {
    let count = 0;
    for (const connection of this.connections.values()) {
      if (connection.socket != null) count += 1;
    }
    return count;
  }

  getDiagnostics(): {
    streams: string[];
    openSockets: number;
    status: Record<string, DepthStatus>;
    log: DepthLogEntry[];
  } {
    const status: Record<string, DepthStatus> = {};
    for (const [stream, connection] of this.connections) status[stream] = connection.status;
    return {
      streams: [...this.handlers.keys()].sort(),
      openSockets: this.openSockets(),
      status,
      log: [...this.log],
    };
  }

  private note(event: string, detail: string): void {
    this.log.push({ at: this.env.now(), event, detail });
    if (this.log.length > LOG_LIMIT) this.log.shift();
  }

  private open(stream: string): void {
    const previous = this.connections.get(stream);
    if (previous && !previous.closed && previous.socket != null) return;
    const connection: Connection = previous ?? {
      stream,
      socket: null,
      attempt: 0,
      lastFrameAt: 0,
      reconnectTimer: null,
      renewTimer: null,
      status: "idle",
      closed: false,
    };
    connection.closed = false;
    this.connections.set(stream, connection);
    this.connect(connection);
    this.ensureHealthTimer();
  }

  private connect(connection: Connection): void {
    const host = DEPTH_HOSTS[connection.attempt % DEPTH_HOSTS.length] ?? DEPTH_HOSTS[0];
    const socket = this.env.open(partialDepthSocketUrl(connection.stream, host));
    if (!socket) {
      connection.status = "stale";
      return;
    }
    connection.socket = socket;
    connection.status = "connecting";
    connection.lastFrameAt = 0;
    this.note("open", connection.stream);

    socket.onopen = () => {
      if (connection.closed) return;
      connection.status = "connecting";
      connection.renewTimer = setTimeout(() => {
        // Binance cuts the connection at 24h; renew a little early.
        this.replace(connection, "renew");
      }, RENEW_BEFORE_MS);
    };
    socket.onmessage = (event) => {
      if (connection.closed) return;
      connection.lastFrameAt = this.env.now();
      connection.status = "live";
      let payload: unknown = event.data;
      if (typeof payload === "string") {
        try {
          payload = JSON.parse(payload) as unknown;
        } catch {
          return;
        }
      }
      const set = this.handlers.get(connection.stream);
      if (!set) return;
      const frame: DepthFrame = { stream: connection.stream, data: payload };
      for (const handler of [...set]) {
        try {
          handler(frame);
        } catch {
          /* one failing consumer never breaks the socket */
        }
      }
    };
    const drop = () => {
      if (connection.closed) return;
      connection.socket = null;
      connection.status = "stale";
      if (connection.renewTimer != null) {
        clearTimeout(connection.renewTimer);
        connection.renewTimer = null;
      }
      if (!this.handlers.has(connection.stream)) {
        this.connections.delete(connection.stream);
        return;
      }
      connection.attempt += 1;
      this.note("reconnect", connection.stream);
      connection.reconnectTimer = setTimeout(() => {
        connection.reconnectTimer = null;
        if (connection.closed || !this.handlers.has(connection.stream)) return;
        this.connect(connection);
      }, backoffDelayMs(connection.attempt));
    };
    socket.onclose = drop;
    socket.onerror = drop;
  }

  private replace(connection: Connection, reason: string): void {
    const socket = connection.socket;
    connection.socket = null;
    connection.status = "connecting";
    this.note(reason, connection.stream);
    try {
      socket?.close();
    } catch {
      /* already gone */
    }
    if (this.handlers.has(connection.stream)) this.connect(connection);
  }

  private close(stream: string): void {
    const connection = this.connections.get(stream);
    if (!connection) return;
    connection.closed = true;
    if (connection.reconnectTimer != null) clearTimeout(connection.reconnectTimer);
    if (connection.renewTimer != null) clearTimeout(connection.renewTimer);
    connection.reconnectTimer = null;
    connection.renewTimer = null;
    const socket = connection.socket;
    connection.socket = null;
    connection.status = "idle";
    this.note("close", stream);
    try {
      socket?.close();
    } catch {
      /* already gone */
    }
    this.connections.delete(stream);
    if (this.handlers.size === 0) this.stopHealthTimer();
  }

  private ensureHealthTimer(): void {
    if (this.healthTimer != null) return;
    this.healthTimer = setInterval(() => {
      const now = this.env.now();
      let live = 0;
      for (const connection of this.connections.values()) {
        if (connection.socket == null) continue;
        if (connection.lastFrameAt === 0) continue; // still connecting
        if (now - connection.lastFrameAt > STALE_AFTER_MS) {
          if (connection.status !== "stale") this.note("stale", connection.stream);
          connection.status = "stale";
        } else {
          connection.status = "live";
          live += 1;
        }
      }
      // Nothing to watch: stop the timer rather than burn a wake-up per second.
      if (live === 0 && this.connections.size === 0) this.stopHealthTimer();
    }, 1_000);
    (this.healthTimer as unknown as { unref?: () => void }).unref?.();
  }

  private stopHealthTimer(): void {
    if (this.healthTimer == null) return;
    clearInterval(this.healthTimer);
    this.healthTimer = null;
  }
}

/** One manager per page: the DOM panel mounts and unmounts against it. */
export const depthStreams = new DepthStreams();

// Read-only diagnostics for the e2e suite, mirroring `window.__mawsOrderflow()`.
// Never registered in a production build.
if (typeof window !== "undefined" && process.env.NODE_ENV !== "production") {
  (window as unknown as { __mawsDepth?: () => unknown }).__mawsDepth = () =>
    depthStreams.getDiagnostics();
}

export { CONNECTION_LIFETIME_MS };
