import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import {
  AGG_TRADES_MAX_PAGES,
  AGG_TRADES_PAGE_LIMIT,
  BACKFILL_COOLDOWN_MS,
  fetchAggTrades,
  resetAggTradesBackfillBudget,
} from "@/lib/orderflow/agg-trades-rest";

/**
 * REST backfill: page walking inside the documented weight/param rules, the
 * per-symbol cooldown, and the "incomplete" answer the view labels
 * "since connect".
 */

const BASE = 1_700_000_000_000;

function rows(fromId: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    a: fromId + i,
    p: "1",
    q: "2",
    T: BASE + (fromId + i),
    m: false,
  }));
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response;
}

type Call = string;

function fakeFetch(sequence: unknown[], calls: Call[]) {
  let index = 0;
  return (async (url: string) => {
    calls.push(url);
    const next = sequence[index];
    index += 1;
    return next as Response;
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  resetAggTradesBackfillBudget();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("paging", () => {
  test("walks a full page into the next one and stops on a short page", async () => {
    const calls: Call[] = [];
    const fetchImpl = fakeFetch(
      [jsonResponse(rows(0, AGG_TRADES_PAGE_LIMIT)), jsonResponse(rows(AGG_TRADES_PAGE_LIMIT, 10))],
      calls,
    );
    const result = await fetchAggTrades("PEPEUSDT", { fromMs: BASE, fetchImpl });
    expect(result.aborted).toBe(false);
    expect(result.complete).toBe(true);
    expect(result.trades).toHaveLength(AGG_TRADES_PAGE_LIMIT + 10);
    expect(calls).toHaveLength(2);
    // The proxy (never Binance directly) and the aliased contract symbol.
    expect(calls[0]).toContain("/api/binance/aggTrades?");
    expect(calls[0]).toContain("symbol=1000PEPEUSDT");
    expect(calls[0]).toContain(`limit=${AGG_TRADES_PAGE_LIMIT}`);
    expect(calls[0]).toContain(`startTime=${BASE}`);
    expect(calls[1]).toContain(`startTime=${BASE + AGG_TRADES_PAGE_LIMIT - 1 + 1}`);
  });

  test("a full page at the page budget is reported incomplete", async () => {
    const calls: Call[] = [];
    const fetchImpl = fakeFetch(
      Array.from({ length: AGG_TRADES_MAX_PAGES }, () =>
        jsonResponse(rows(0, AGG_TRADES_PAGE_LIMIT)),
      ),
      calls,
    );
    const result = await fetchAggTrades("BTCUSDT", { fromMs: BASE, pages: 1, fetchImpl });
    expect(calls).toHaveLength(1);
    expect(result.complete).toBe(false);
  });

  test("a repeated boundary row is not returned twice", async () => {
    const calls: Call[] = [];
    const first = rows(0, 2);
    const second = rows(1, 2);
    const fetchImpl = fakeFetch([jsonResponse(first), jsonResponse(second)], calls);
    const result = await fetchAggTrades("BTCUSDT", { fromMs: BASE, limit: 2, fetchImpl });
    expect(result.trades.map((trade) => trade.id)).toEqual([0, 1, 2]);
  });

  test("an empty page means the bar is fully covered", async () => {
    const calls: Call[] = [];
    const result = await fetchAggTrades("BTCUSDT", {
      fromMs: BASE,
      fetchImpl: fakeFetch([jsonResponse([])], calls),
    });
    expect(result).toEqual({ trades: [], complete: true, aborted: false });
  });
});

describe("budgets and failures", () => {
  test("a second backfill for the same symbol is skipped inside the cooldown", async () => {
    const calls: Call[] = [];
    const fetchImpl = fakeFetch([jsonResponse([]), jsonResponse([])], calls);
    await fetchAggTrades("BTCUSDT", { fromMs: BASE, fetchImpl });
    const second = await fetchAggTrades("BTCUSDT", { fromMs: BASE, fetchImpl });
    expect(calls).toHaveLength(1);
    expect(second.aborted).toBe(true);
  });

  test("the cooldown ends after its window", async () => {
    const calls: Call[] = [];
    const fetchImpl = fakeFetch([jsonResponse([]), jsonResponse([])], calls);
    const realNow = Date.now();
    jest.spyOn(Date, "now").mockReturnValue(realNow);
    await fetchAggTrades("BTCUSDT", { fromMs: BASE, fetchImpl });
    jest.spyOn(Date, "now").mockReturnValue(realNow + BACKFILL_COOLDOWN_MS + 1);
    await fetchAggTrades("BTCUSDT", { fromMs: BASE, fetchImpl });
    expect(calls).toHaveLength(2);
  });

  test("another symbol is not blocked by the cooldown", async () => {
    const calls: Call[] = [];
    const fetchImpl = fakeFetch([jsonResponse([]), jsonResponse([])], calls);
    await fetchAggTrades("BTCUSDT", { fromMs: BASE, fetchImpl });
    await fetchAggTrades("ETHUSDT", { fromMs: BASE, fetchImpl });
    expect(calls).toHaveLength(2);
  });

  test("an HTTP error or a thrown fetch is reported aborted", async () => {
    const calls: Call[] = [];
    const http = await fetchAggTrades("BTCUSDT", {
      fromMs: BASE,
      fetchImpl: fakeFetch([jsonResponse({}, false, 429)], calls),
    });
    expect(http).toEqual({ trades: [], complete: false, aborted: true });

    resetAggTradesBackfillBudget();
    const throwing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const offline = await fetchAggTrades("ETHUSDT", { fromMs: BASE, fetchImpl: throwing });
    expect(offline.aborted).toBe(true);
  });

  test("keeps the rows fetched before a later page failed", async () => {
    const calls: Call[] = [];
    const result = await fetchAggTrades("BTCUSDT", {
      fromMs: BASE,
      fetchImpl: fakeFetch([jsonResponse(rows(0, AGG_TRADES_PAGE_LIMIT)), jsonResponse({}, false, 503)], calls),
    });
    expect(result.trades).toHaveLength(AGG_TRADES_PAGE_LIMIT);
    expect(result.aborted).toBe(true);
    expect(result.complete).toBe(false);
  });
});
