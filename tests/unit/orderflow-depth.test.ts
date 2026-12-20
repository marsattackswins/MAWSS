import {
  DepthBookModel,
  depthSnapshot,
  isCrossedBook,
  normalizeDepthEvent,
  normalizeDepthSnapshot,
  type DepthBook,
} from "@/lib/orderflow/depth";
import {
  DEFAULT_DEPTH_LEVELS,
  DEFAULT_DEPTH_SPEED,
  DepthStreams,
  partialDepthSocketUrl,
  partialDepthStreamName,
  type DepthStatus,
} from "@/lib/orderflow/depth-stream";
import type { OrderflowSocket, OrderflowStreamEnv } from "@/lib/orderflow/streams";

/**
 * DOM ladder v1 — normalized against Binance's documented partial book payload
 * (Partial Book Depth Streams: levels 5/10/20, speeds 250/500/100 ms, `u` final
 * update id). Everything here runs against fakes; no exchange is contacted.
 */

function frame(over: Record<string, unknown> = {}, combined = true) {
  const data = {
    e: "depthUpdate",
    E: 1_700_000_000_000,
    T: 1_700_000_000_000,
    s: "BTCUSDT",
    U: 100,
    u: 105,
    pu: 99,
    b: [
      ["100.0", "2"],
      ["99.5", "3"],
    ],
    a: [
      ["100.5", "1"],
      ["101.0", "4"],
    ],
    ...over,
  };
  return combined ? { stream: "btcusdt@depth20@100ms", data } : data;
}

function book(over: Partial<DepthBook> = {}): DepthBook {
  return {
    symbol: "BTCUSDT",
    lastUpdateId: 1,
    eventTimeMs: 0,
    bids: [
      { price: 100, qty: 2 },
      { price: 99.5, qty: 3 },
    ],
    asks: [
      { price: 100.5, qty: 1 },
      { price: 101, qty: 4 },
    ],
    ...over,
  };
}

describe("normalizeDepthEvent", () => {
  it("reads the combined and the raw payload", () => {
    const combined = normalizeDepthEvent(frame());
    const raw = normalizeDepthEvent(frame({}, false));
    expect(combined).toEqual(raw);
    expect(combined).toMatchObject({
      symbol: "BTCUSDT",
      lastUpdateId: 105,
      eventTimeMs: 1_700_000_000_000,
    });
    expect(combined?.bids[0]).toEqual({ price: 100, qty: 2 });
    expect(combined?.asks[0]).toEqual({ price: 100.5, qty: 1 });
  });

  it("sorts both sides best-first even if the payload does not", () => {
    const normalized = normalizeDepthEvent(
      frame({
        b: [
          ["99.5", "3"],
          ["100.0", "2"],
        ],
        a: [
          ["101.0", "4"],
          ["100.5", "1"],
        ],
      }),
    );
    expect(normalized?.bids.map((level) => level.price)).toEqual([100, 99.5]);
    expect(normalized?.asks.map((level) => level.price)).toEqual([100.5, 101]);
  });

  it("drops zero-quantity levels and non-USDT symbols", () => {
    const normalized = normalizeDepthEvent(frame({ b: [["100", "0"], ["99", "1"]] }));
    expect(normalized?.bids).toEqual([{ price: 99, qty: 1 }]);
    expect(normalizeDepthEvent(frame({ s: "BTCUSDC" }))).toBeNull();
  });

  it("refuses anything that is not a partial depth frame", () => {
    expect(normalizeDepthEvent(null)).toBeNull();
    expect(normalizeDepthEvent(frame({ e: "aggTrade" }))).toBeNull();
    expect(normalizeDepthEvent(frame({ b: [] }))).toBeNull();
    expect(normalizeDepthEvent(frame({ a: [] }))).toBeNull();
    expect(normalizeDepthEvent(frame({ u: "abc" }))).toBeNull();
    expect(normalizeDepthEvent({ stream: 1, data: {} })).toBeNull();
  });
});

describe("normalizeDepthSnapshot", () => {
  it("reads a REST order book snapshot into the stream book shape", () => {
    const snapshot = normalizeDepthSnapshot({
      symbol: "BTCUSDT",
      lastUpdateId: 500,
      E: 1_700_000_000_000,
      T: 1_700_000_000_000,
      bids: [["100.0", "2"], ["99.5", "3"]],
      asks: [["101.0", "4"], ["100.5", "1"]],
    });
    expect(snapshot).toMatchObject({ symbol: "BTCUSDT", lastUpdateId: 500 });
    expect(snapshot?.bids).toEqual([
      { price: 100, qty: 2 },
      { price: 99.5, qty: 3 },
    ]);
    expect(snapshot?.asks).toEqual([
      { price: 100.5, qty: 1 },
      { price: 101, qty: 4 },
    ]);
  });

  it("rejects an empty, crossed-symbol or malformed snapshot", () => {
    expect(normalizeDepthSnapshot(null)).toBeNull();
    expect(normalizeDepthSnapshot({ lastUpdateId: 1, bids: [], asks: [["100", "1"]] })).toBeNull();
    expect(normalizeDepthSnapshot({ symbol: "BTCUSDC", lastUpdateId: 1, bids: [["100", "1"]], asks: [["101", "1"]] })).toBeNull();
    expect(normalizeDepthSnapshot({ symbol: "BTCUSDT", lastUpdateId: "x", bids: [["100", "1"]], asks: [["101", "1"]] })).toBeNull();
  });
});

describe("crossed book", () => {
  it("detects a best bid at or above the best ask", () => {
    expect(
      isCrossedBook({ bids: [{ price: 101, qty: 1 }], asks: [{ price: 100, qty: 1 }] }),
    ).toBe(true);
    expect(
      isCrossedBook({ bids: [{ price: 100, qty: 1 }], asks: [{ price: 100, qty: 1 }] }),
    ).toBe(true);
    expect(isCrossedBook(book())).toBe(false);
  });
});

describe("DepthBookModel ordering", () => {
  it("accepts a newer book and rejects an older or equal one", () => {
    const model = new DepthBookModel();
    expect(model.ingest(book({ lastUpdateId: 10 }))).toBe("accepted");
    expect(model.ingest(book({ lastUpdateId: 11 }))).toBe("accepted");
    expect(model.ingest(book({ lastUpdateId: 11 }))).toBe("out-of-order");
    expect(model.ingest(book({ lastUpdateId: 9 }))).toBe("out-of-order");
    expect(model.snapshot()?.lastUpdateId).toBe(11);
  });

  it("never shows a crossed book and stays resyncing until a valid frame", () => {
    const model = new DepthBookModel();
    model.ingest(book({ lastUpdateId: 10 }));
    expect(model.state).toBe("live");

    const crossed = book({
      lastUpdateId: 12,
      bids: [{ price: 101, qty: 1 }],
      asks: [{ price: 100, qty: 1 }],
    });
    expect(model.ingest(crossed)).toBe("crossed");
    expect(model.state).toBe("resyncing");
    // The displayed book is still the last good one — never the crossed frame.
    expect(model.snapshot()?.lastUpdateId).toBe(10);

    expect(model.ingest(book({ lastUpdateId: 13 }))).toBe("accepted");
    expect(model.state).toBe("live");
  });

  it("reads syncing before the first frame and after reset", () => {
    const model = new DepthBookModel();
    expect(model.state).toBe("syncing");
    model.ingest(book());
    expect(model.state).toBe("live");
    model.reset();
    expect(model.state).toBe("syncing");
    expect(model.snapshot()).toBeNull();
  });
});

describe("depthSnapshot", () => {
  it("reports spread, mid, imbalance and per-level cumulative size", () => {
    const snapshot = depthSnapshot(book());
    expect(snapshot.bestBid).toBe(100);
    expect(snapshot.bestAsk).toBe(100.5);
    expect(snapshot.spread).toBeCloseTo(0.5);
    expect(snapshot.mid).toBeCloseTo(100.25);
    // bids 2+3 = 5, asks 1+4 = 5 → balanced.
    expect(snapshot.imbalance).toBeCloseTo(0);
    expect(snapshot.bids.map((row) => row.cumulative)).toEqual([2, 5]);
    expect(snapshot.asks.map((row) => row.cumulative)).toEqual([1, 5]);
    expect(snapshot.cumulativeBids).toBe(5);
    expect(snapshot.cumulativeAsks).toBe(5);
    expect(snapshot.crossed).toBe(false);
  });

  it("measures imbalance over the requested number of levels only", () => {
    const snapshot = depthSnapshot(
      book({
        bids: [
          { price: 100, qty: 10 },
          { price: 99, qty: 10 },
        ],
        asks: [{ price: 101, qty: 1 }],
      }),
      1,
    );
    expect(snapshot.bids).toHaveLength(1);
    expect(snapshot.cumulativeBids).toBe(10);
    expect(snapshot.imbalance).toBeCloseTo(9 / 11);
  });
});

describe("stream naming", () => {
  it("uses the documented partial-depth name on the routed public path", () => {
    // Style, levels and payload per Partial Book Depth Streams; the path per
    // Connect (`/public` for high-frequency public market streams).
    expect(partialDepthStreamName("BTCUSDT")).toBe("btcusdt@depth20@100ms");
    expect(partialDepthStreamName("BTCUSDT", 5, "500ms")).toBe("btcusdt@depth5@500ms");
    expect(DEFAULT_DEPTH_LEVELS).toBe(20);
    expect(DEFAULT_DEPTH_SPEED).toBe("100ms");
    expect(partialDepthSocketUrl("btcusdt@depth20@100ms", "wss://fstream.binance.com")).toBe(
      "wss://fstream.binance.com/public/ws/btcusdt@depth20@100ms",
    );
  });
});

describe("DepthStreams lifecycle", () => {
  // `OrderflowSocket` has no `send`: the manager cannot write to the socket.
  type FakeSocket = OrderflowSocket & {
    fire: (event: "open" | "message" | "close" | "error", data?: unknown) => void;
    closed: boolean;
  };

  function harness() {
    let now = 1_000;
    const sockets: FakeSocket[] = [];
    const env: OrderflowStreamEnv = {
      now: () => now,
      open: (url) => {
        const handlers: Record<string, (data?: unknown) => void> = {};
        const socket: FakeSocket = {
          closed: false,
          close: () => {
            socket.closed = true;
          },
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          fire: (event, data) => handlers[event]?.(data),
        };
        // onX are plain slots on OrderflowSocket; route them through `fire`.
        Object.defineProperties(socket, {
          onopen: { get: () => handlers.open ?? null, set: (fn) => (handlers.open = fn) },
          onmessage: { get: () => handlers.message ?? null, set: (fn) => (handlers.message = fn) },
          onclose: { get: () => handlers.close ?? null, set: (fn) => (handlers.close = fn) },
          onerror: { get: () => handlers.error ?? null, set: (fn) => (handlers.error = fn) },
        });
        sockets.push(socket);
        void url;
        return socket;
      },
    };
    return { env, sockets, advance: (ms: number) => (now += ms) };
  }

  it("opens on the first subscriber, reports live, and closes on the last", () => {
    jest.useFakeTimers();
    const { env, sockets, advance } = harness();
    const streams = new DepthStreams(env);
    const received: unknown[] = [];

    const off = streams.subscribe("btcusdt@depth20@100ms", (incoming) => received.push(incoming.data));
    expect(sockets).toHaveLength(1);
    expect(streams.openSockets()).toBe(1);
    expect(streams.getStatus("btcusdt@depth20@100ms")).toBe<DepthStatus>("connecting");

    advance(10);
    sockets[0].fire("open");
    sockets[0].fire("message", JSON.stringify(frame()));
    expect(received).toHaveLength(1);
    expect(streams.getStatus("btcusdt@depth20@100ms")).toBe<DepthStatus>("live");

    off();
    expect(sockets[0].closed).toBe(true);
    expect(streams.openSockets()).toBe(0);
    expect(streams.getStatus("btcusdt@depth20@100ms")).toBe<DepthStatus>("idle");
    // Read-only by construction: the socket contract has no write method.
    expect("send" in sockets[0]).toBe(false);
    jest.useRealTimers();
  });

  it("goes stale when frames stop and recovers on the next one", () => {
    jest.useFakeTimers();
    const { env, sockets, advance } = harness();
    const streams = new DepthStreams(env);
    const off = streams.subscribe("btcusdt@depth20@100ms", () => undefined);

    advance(10);
    sockets[0].fire("message", JSON.stringify(frame()));
    expect(streams.getStatus("btcusdt@depth20@100ms")).toBe<DepthStatus>("live");

    advance(6_000);
    jest.advanceTimersByTime(1_100);
    expect(streams.getStatus("btcusdt@depth20@100ms")).toBe<DepthStatus>("stale");

    sockets[0].fire("message", JSON.stringify(frame({ u: 200 })));
    expect(streams.getStatus("btcusdt@depth20@100ms")).toBe<DepthStatus>("live");
    off();
    jest.useRealTimers();
  });

  it("backs off and reopens after a drop while someone still needs it", () => {
    jest.useFakeTimers();
    const { env, sockets } = harness();
    const streams = new DepthStreams(env);
    const off = streams.subscribe("btcusdt@depth20@100ms", () => undefined);
    expect(sockets).toHaveLength(1);

    sockets[0].fire("close");
    expect(streams.openSockets()).toBe(0);
    expect(streams.getStatus("btcusdt@depth20@100ms")).toBe<DepthStatus>("stale");
    jest.runOnlyPendingTimers();
    expect(sockets).toHaveLength(2);

    off();
    jest.useRealTimers();
  });
});
