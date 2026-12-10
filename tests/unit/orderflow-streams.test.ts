import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import {
  ALL_FORCE_ORDERS_STREAM,
  BACKOFF_BASE_MS,
  MAX_STREAMS_PER_CONNECTION,
  OrderflowStreams,
  RENEW_BEFORE_MS,
  STALE_AFTER_MS,
  STREAM_HOSTS,
  aggTradeStreamName,
  forceOrderStreamName,
  orderflowSocketUrl,
  type OrderflowFrame,
  type OrderflowSocket,
} from "@/lib/orderflow/streams";

/**
 * Stream life cycle with a fake socket and fake timers: the routed `/market`
 * URL, status transitions, backoff reconnects, the pre-24h renewal, and zero
 * sockets once the last subscriber leaves.
 */

class FakeSocket implements OrderflowSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(readonly url: string) {}

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.();
  }

  deliver(stream: string, data: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ stream, data }) });
  }
}

function harness(hidden = false) {
  const sockets: FakeSocket[] = [];
  const manager = new OrderflowStreams(
    {
      now: () => Date.now(),
      open: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
    { isHidden: () => hidden },
  );
  return { manager, sockets };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
  jest.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("socket URL", () => {
  test("uses Binance's routed /market path for one stream", () => {
    expect(orderflowSocketUrl(["btcusdt@aggTrade"], STREAM_HOSTS[0])).toBe(
      "wss://fstream.binance.com/market/ws/btcusdt@aggTrade",
    );
  });

  test("uses the combined form, sorted, for several streams", () => {
    expect(
      orderflowSocketUrl(["ethusdt@aggTrade", "btcusdt@aggTrade"], STREAM_HOSTS[1]),
    ).toBe(
      `wss://fstream.binancefuture.com/market/stream?streams=btcusdt@aggTrade/ethusdt@aggTrade`,
    );
  });

  test("stream names are lowercase, as Binance requires", () => {
    expect(aggTradeStreamName("1000PEPEUSDT")).toBe("1000pepeusdt@aggTrade");
    expect(forceOrderStreamName("BTCUSDT")).toBe("btcusdt@forceOrder");
  });
});

describe("subscription life cycle", () => {
  test("opens one socket on the first subscriber and reports connecting", () => {
    const { manager, sockets } = harness();
    const off = manager.subscribe("btcusdt@aggTrade", () => undefined);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toContain("/market/ws/btcusdt@aggTrade");
    expect(manager.getStatus()).toBe("connecting");
    off();
    expect(manager.getStatus()).toBe("idle");
  });

  test("two subscribers for the same stream share one socket", () => {
    const { manager, sockets } = harness();
    const a = manager.subscribe("btcusdt@aggTrade", () => undefined);
    const b = manager.subscribe("btcusdt@aggTrade", () => undefined);
    expect(sockets).toHaveLength(1);
    a();
    expect(sockets[0].closed).toBe(false);
    b();
    expect(sockets[0].closed).toBe(true);
    expect(manager.getDiagnostics().openSockets).toBe(0);
  });

  test("a new stream rebuilds the combined socket", () => {
    const { manager, sockets } = harness();
    manager.subscribe("btcusdt@aggTrade", () => undefined);
    manager.subscribe("ethusdt@aggTrade", () => undefined);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].url).toContain("/market/stream?streams=");
    expect(sockets[0].closed).toBe(true);
  });

  test("closing the last subscriber closes every socket and timer", () => {
    const { manager, sockets } = harness();
    const offA = manager.subscribe("btcusdt@aggTrade", () => undefined);
    const offB = manager.subscribe("ethusdt@aggTrade", () => undefined);
    sockets.forEach((socket) => socket.open());
    offA();
    offB();
    expect(sockets.every((socket) => socket.closed)).toBe(true);
    expect(manager.getDiagnostics().openSockets).toBe(0);
    expect(manager.getStatus()).toBe("idle");
    // No health interval and no pending renewal survive a closed panel.
    expect(jest.getTimerCount()).toBe(0);
  });

  test("streams beyond the documented connection limit get another socket", () => {
    // Adding a stream rewrites the socket (the URL is the subscription), so
    // only the FINAL pairing matters here: 1025 streams must not be crammed
    // onto one connection.
    expect(MAX_STREAMS_PER_CONNECTION).toBe(1_024);
    const { manager, sockets } = harness();
    const offs: Array<() => void> = [];
    for (let i = 0; i <= MAX_STREAMS_PER_CONNECTION; i += 1) {
      offs.push(manager.subscribe(`sym${i}@aggTrade`, () => undefined));
    }
    const live = sockets.filter((socket) => !socket.closed);
    expect(live).toHaveLength(2);
    expect(manager.getDiagnostics().openSockets).toBe(2);
    offs.forEach((off) => off());
    expect(sockets.every((socket) => socket.closed)).toBe(true);
  });
});

describe("frames and staleness", () => {
  test("a frame goes only to its stream's handlers and marks live", () => {
    const { manager, sockets } = harness();
    const received: OrderflowFrame[] = [];
    manager.subscribe("btcusdt@aggTrade", (frame) => received.push(frame));
    const other = jest.fn();
    manager.subscribe("ethusdt@aggTrade", other as (frame: OrderflowFrame) => void);
    sockets.forEach((socket) => socket.open());

    sockets[1].deliver("btcusdt@aggTrade", { e: "aggTrade" });
    expect(received).toHaveLength(1);
    expect(received[0].data).toEqual({ e: "aggTrade" });
    expect(other).not.toHaveBeenCalled();
    expect(manager.getStatus()).toBe("live");
  });

  test("a raw single-stream aggregate trade reaches its handler and marks live", () => {
    const { manager, sockets } = harness();
    const received: OrderflowFrame[] = [];
    manager.subscribe("btcusdt@aggTrade", (frame) => received.push(frame));
    sockets[0].open();

    const trade = {
      e: "aggTrade",
      E: 1_700_000_000_000,
      s: "BTCUSDT",
      a: 42,
      p: "65000",
      q: "0.1",
      f: 42,
      l: 42,
      T: 1_700_000_000_000,
      m: false,
    };
    sockets[0].onmessage?.({ data: JSON.stringify(trade) });

    expect(received).toEqual([{ stream: "btcusdt@aggTrade", data: trade }]);
    expect(manager.getStatus()).toBe("live");
  });

  test("a raw trade for an unsubscribed symbol does not mark the stream live", () => {
    const { manager, sockets } = harness();
    manager.subscribe("btcusdt@aggTrade", () => undefined);
    sockets[0].open();

    sockets[0].onmessage?.({
      data: JSON.stringify({ e: "aggTrade", s: "ETHUSDT", p: "3000", q: "1", T: 1 }),
    });

    expect(manager.getStatus()).toBe("connecting");
  });

  test("a raw force-order event reaches its symbol's handler", () => {
    const { manager, sockets } = harness();
    const received: OrderflowFrame[] = [];
    manager.subscribe("btcusdt@forceOrder", (frame) => received.push(frame));
    sockets[0].open();
    const liquidation = {
      e: "forceOrder",
      E: 1_700_000_000_000,
      o: { s: "BTCUSDT", S: "SELL", i: 17, ap: "65000", z: "0.1", T: 1_700_000_000_000 },
    };

    sockets[0].onmessage?.({ data: JSON.stringify(liquidation) });

    expect(received).toEqual([
      { stream: "btcusdt@forceOrder", data: liquidation },
    ]);
    expect(manager.getStatus()).toBe("live");
  });

  test("a raw force-order for an unsubscribed symbol does not mark the stream live", () => {
    const { manager, sockets } = harness();
    manager.subscribe("btcusdt@forceOrder", () => undefined);
    sockets[0].open();

    sockets[0].onmessage?.({
      data: JSON.stringify({
        e: "forceOrder",
        E: 1,
        o: { s: "ETHUSDT", S: "SELL", i: 1, ap: "3000", z: "1", T: 1 },
      }),
    });

    expect(manager.getStatus()).toBe("connecting");
  });

  test("a raw force-order object or array reaches !forceOrder@arr subscribers", () => {
    const { manager, sockets } = harness();
    const received: OrderflowFrame[] = [];
    manager.subscribe(ALL_FORCE_ORDERS_STREAM, (frame) => received.push(frame));
    sockets[0].open();

    const ethLiq = {
      e: "forceOrder",
      E: 1_700_000_000_000,
      o: { s: "ETHUSDT", S: "BUY", i: 19, ap: "3000", z: "2", T: 1_700_000_000_000 },
    };
    sockets[0].onmessage?.({ data: JSON.stringify(ethLiq) });
    sockets[0].onmessage?.({ data: JSON.stringify([ethLiq]) });

    expect(received).toEqual([
      { stream: ALL_FORCE_ORDERS_STREAM, data: ethLiq },
      { stream: ALL_FORCE_ORDERS_STREAM, data: [ethLiq] },
    ]);
    expect(manager.getStatus()).toBe("live");
  });

  test("a throwing handler does not starve the others", () => {
    const { manager, sockets } = harness();
    const good = jest.fn();
    manager.subscribe("btcusdt@aggTrade", () => {
      throw new Error("view failed");
    });
    manager.subscribe("btcusdt@aggTrade", good as (frame: OrderflowFrame) => void);
    sockets[0].open();
    sockets[0].deliver("btcusdt@aggTrade", {});
    expect(good).toHaveBeenCalledTimes(1);
  });

  test("no frame for five seconds turns live into an explicit stale", () => {
    const { manager, sockets } = harness();
    manager.subscribe("btcusdt@aggTrade", () => undefined);
    sockets[0].open();
    sockets[0].deliver("btcusdt@aggTrade", {});
    expect(manager.getStatus()).toBe("live");

    jest.advanceTimersByTime(STALE_AFTER_MS + 1_000);
    expect(manager.getStatus()).toBe("stale");

    sockets[0].deliver("btcusdt@aggTrade", {});
    expect(manager.getStatus()).toBe("live");
  });

  test("a hidden tab is not read as a dead stream", () => {
    const { manager, sockets } = harness(true);
    manager.subscribe("btcusdt@aggTrade", () => undefined);
    sockets[0].open();
    jest.advanceTimersByTime(STALE_AFTER_MS * 4);
    expect(manager.getStatus()).toBe("connecting");
  });
});

describe("drops and renewal", () => {
  test("a drop reports stale, then reconnects on the fallback host", () => {
    const { manager, sockets } = harness();
    manager.subscribe("btcusdt@aggTrade", () => undefined);
    sockets[0].open();
    sockets[0].deliver("btcusdt@aggTrade", {});

    sockets[0].onclose?.();
    expect(manager.getStatus()).toBe("stale");
    expect(manager.getDiagnostics().reconnects).toBe(1);

    jest.advanceTimersByTime(BACKOFF_BASE_MS);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].url.startsWith(STREAM_HOSTS[1] ?? "")).toBe(true);
    expect(sockets[1].url).toContain("/market/ws/btcusdt@aggTrade");
  });

  test("reconnects are renewed before Binance's 24 hour limit", () => {
    const { manager, sockets } = harness();
    manager.subscribe("btcusdt@aggTrade", () => undefined);
    sockets[0].open();
    sockets[0].deliver("btcusdt@aggTrade", {});

    jest.advanceTimersByTime(RENEW_BEFORE_MS + 1);
    const diagnostics = manager.getDiagnostics();
    expect(diagnostics.renewals).toBe(1);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    // The old socket was closed and a fresh one opened on the primary host.
    expect(sockets[0].closed).toBe(true);
    expect(sockets[sockets.length - 1].closed).toBe(false);
  });

  test("a socket error closes the socket and schedules the backoff", () => {
    const { manager, sockets } = harness();
    manager.subscribe("btcusdt@aggTrade", () => undefined);
    sockets[0].open();
    sockets[0].onerror?.();
    expect(sockets[0].closed).toBe(true);
    expect(manager.getStatus()).toBe("stale");
  });

  test("unsubscribing while a reconnect is pending cancels it", () => {
    const { manager, sockets } = harness();
    const off = manager.subscribe("btcusdt@aggTrade", () => undefined);
    sockets[0].open();
    sockets[0].onclose?.();
    jest.advanceTimersByTime(BACKOFF_BASE_MS / 2);
    off();
    jest.advanceTimersByTime(BACKOFF_BASE_MS * 4);
    expect(sockets).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
