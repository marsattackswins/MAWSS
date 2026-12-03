import { describe, expect, test } from "@jest/globals";
import {
  aggressorSide,
  appSymbolForStreams,
  appSymbolFromBinance,
  normalizeAggTradeEvent,
  normalizeAggTradeRow,
  normalizeAggTradeRows,
} from "@/lib/orderflow/agg-trade";

/**
 * Aggregate-trade normalization: payload fields, the buyer-is-maker flag and
 * the app-symbol mapping. Binance's own examples are used verbatim.
 */

function event(over: Record<string, unknown> = {}) {
  return {
    stream: "btcusdt@aggTrade",
    data: {
      e: "aggTrade",
      E: 1_700_000_000_000,
      s: "BTCUSDT",
      a: 5933014,
      p: "0.001",
      q: "100",
      nq: "90",
      f: 100,
      l: 105,
      T: 1_700_000_000_123,
      m: false,
      ...over,
    },
  };
}

describe("aggressorSide", () => {
  test("buyer-as-maker true means the seller crossed", () => {
    expect(aggressorSide(true)).toBe("sell");
  });

  test("buyer-as-maker false means the buyer crossed", () => {
    expect(aggressorSide(false)).toBe("buy");
  });

  test("a missing or non-boolean flag is never guessed", () => {
    for (const value of [undefined, null, "true", 1, 0, "false"]) {
      expect(aggressorSide(value)).toBeNull();
    }
  });
});

describe("appSymbolFromBinance", () => {
  test("maps the documented example and the app's own aliases", () => {
    expect(appSymbolFromBinance("BTCUSDT")).toBe("BTCUSDT");
    expect(appSymbolFromBinance("btcusdt")).toBe("BTCUSDT");
    expect(appSymbolFromBinance("1000PEPEUSDT")).toBe("PEPEUSDT");
    expect(appSymbolFromBinance("POLUSDT")).toBe("MATICUSDT");
  });

  test("skips non-USDT contracts and non-strings", () => {
    expect(appSymbolFromBinance("BTCUSD")).toBeNull();
    expect(appSymbolFromBinance("")).toBeNull();
    expect(appSymbolFromBinance(null)).toBeNull();
    expect(appSymbolFromBinance(42)).toBeNull();
  });
});

describe("appSymbolForStreams", () => {
  test("strips the pane's perpetual suffix and slashes", () => {
    expect(appSymbolForStreams("BTCUSDT.P")).toBe("BTCUSDT");
    expect(appSymbolForStreams("btcusdtp")).toBe("BTCUSDTP");
    expect(appSymbolForStreams("1000PEPEUSDT.P")).toBe("1000PEPEUSDT");
    expect(appSymbolForStreams("BTC/USDT")).toBe("BTCUSDT");
    expect(appSymbolForStreams("")).toBe("");
  });
});

describe("normalizeAggTradeEvent", () => {
  test("reads the documented payload inside a combined envelope", () => {
    expect(normalizeAggTradeEvent(event())).toEqual({
      symbol: "BTCUSDT",
      trade: {
        id: 5933014,
        timeMs: 1_700_000_000_123,
        price: 0.001,
        qty: 100,
        side: "buy",
      },
    });
  });

  test("a maker buyer yields a sell print", () => {
    expect(normalizeAggTradeEvent(event({ m: true }))?.trade.side).toBe("sell");
  });

  test("accepts a raw payload without the combined envelope", () => {
    expect(normalizeAggTradeEvent(event().data)?.symbol).toBe("BTCUSDT");
  });

  test("rejects another event type, a missing flag and non-USDT symbols", () => {
    expect(normalizeAggTradeEvent(event({ e: "kline" }))).toBeNull();
    expect(normalizeAggTradeEvent(event({ m: undefined }))).toBeNull();
    expect(normalizeAggTradeEvent(event({ s: "BTCUSD" }))).toBeNull();
  });

  test("rejects invalid numbers and a missing id", () => {
    expect(normalizeAggTradeEvent(event({ p: "0" }))).toBeNull();
    expect(normalizeAggTradeEvent(event({ p: "abc" }))).toBeNull();
    expect(normalizeAggTradeEvent(event({ q: "-1" }))).toBeNull();
    expect(normalizeAggTradeEvent(event({ a: 1.5 }))).toBeNull();
    expect(normalizeAggTradeEvent(event({ a: undefined }))).toBeNull();
    expect(normalizeAggTradeEvent(event({ T: undefined }))).toBeNull();
  });

  test("rejects garbage input", () => {
    for (const value of [null, undefined, "aggTrade", 42, []]) {
      expect(normalizeAggTradeEvent(value)).toBeNull();
    }
  });
});

describe("REST rows", () => {
  test("a row uses the same fields without the event wrapper", () => {
    expect(
      normalizeAggTradeRow({
        a: 26129,
        p: "0.01633102",
        q: "4.70443515",
        nq: "4",
        f: 27781,
        l: 27781,
        T: 1498793709153,
        m: true,
      }),
    ).toEqual({
      id: 26129,
      timeMs: 1498793709153,
      price: 0.01633102,
      qty: 4.70443515,
      side: "sell",
    });
  });

  test("a page drops unreadable rows but keeps the rest", () => {
    const rows = normalizeAggTradeRows([
      { a: 1, p: "1", q: "2", T: 1_700_000_000_000, m: false },
      { a: 2, p: "1", q: "2", T: 1_700_000_000_001, m: "no" },
      "junk",
      { a: 3, p: "1", q: "2", T: 1_700_000_000_002, m: true },
    ]);
    expect(rows.map((trade) => trade.id)).toEqual([1, 3]);
    expect(normalizeAggTradeRows({ a: 1 })).toEqual([]);
  });
});
