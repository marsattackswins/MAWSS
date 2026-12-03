import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import type { NextRequest } from "next/server";
import { GET } from "@/app/(maws)/api/binance/aggTrades/route";
import { serverConfig } from "@/lib/server/env/config";
import { createSession, sessionCookieName } from "@/lib/server/auth/session";
import { secureCookieContext } from "@/lib/server/http/guards";

/**
 * The aggregate-trades proxy is read-only public market data. These tests cover
 * its parameter contract (Binance's own bounds) and session handling; they do
 * not cover caching or rate limits.
 */

const mockFetch = jest.fn();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
global.fetch = mockFetch as any;

function operatorCookie(): string {
  const { sessionId } = createSession("agg-trades-validation");
  return `${sessionCookieName(secureCookieContext(serverConfig()))}=${sessionId}`;
}

function makeRequest(params: Record<string, string>, url = "aggTrades"): NextRequest {
  const target = new URL(`http://localhost:3000/api/binance/${url}`);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  return {
    nextUrl: target,
    headers: new Headers({ cookie: operatorCookie() }),
  } as NextRequest;
}

beforeEach(() => {
  mockFetch.mockClear();
  // @ts-expect-error - mock fetch response for validation tests
  mockFetch.mockResolvedValue({ ok: true, status: 200, text: async () => "[]" });
});

describe("aggTrades route", () => {
  test("rejects an unauthenticated request before validation", async () => {
    const url = new URL("http://localhost:3000/api/binance/aggTrades?symbol=BTCUSDT");
    const res = await GET({ nextUrl: url, headers: new Headers() } as NextRequest);
    expect(res.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("accepts a symbol and defaults to 500 rows", async () => {
    const res = await GET(makeRequest({ symbol: "btcusdt" }));
    expect(res.status).toBe(200);
    const upstream = mockFetch.mock.calls[0][0] as string;
    expect(upstream).toContain("/fapi/v1/aggTrades?");
    expect(upstream).toContain("symbol=BTCUSDT");
    expect(upstream).toContain("limit=500");
    const keys = [...new URL(upstream).searchParams.keys()];
    expect(keys).toEqual(["symbol", "limit"]);
  });

  test("rejects an invalid symbol, limit or timestamp", async () => {
    const cases: Array<Record<string, string>> = [
      {},
      { symbol: "BTC" },
      { symbol: "BTC-USDT" },
      { symbol: "BTCUSDT", limit: "0" },
      { symbol: "BTCUSDT", limit: "1001" },
      { symbol: "BTCUSDT", limit: "1.5" },
      { symbol: "BTCUSDT", limit: "" },
      { symbol: "BTCUSDT", fromId: "-1" },
      { symbol: "BTCUSDT", startTime: "1e12" },
      { symbol: "BTCUSDT", endTime: "notanumber" },
    ];
    for (const params of cases) {
      const res = await GET(makeRequest(params));
      expect(res.status).toBe(400);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("rejects fromId combined with a time window", async () => {
    const res = await GET(makeRequest({ symbol: "BTCUSDT", fromId: "5", startTime: "1700000000000" }));
    expect(res.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("rejects a reversed or one-hour-plus time window", async () => {
    const now = 1_700_000_000_000;
    const reversed = await GET(
      makeRequest({ symbol: "BTCUSDT", startTime: String(now), endTime: String(now - 1) }),
    );
    expect(reversed.status).toBe(400);
    const tooWide = await GET(
      makeRequest({
        symbol: "BTCUSDT",
        startTime: String(now - 3_600_001),
        endTime: String(now),
      }),
    );
    expect(tooWide.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("forwards a startTime window inside the hour", async () => {
    const now = 1_700_000_000_000;
    const res = await GET(
      makeRequest({
        symbol: "PEPEUSDT",
        startTime: String(now - 60_000),
        endTime: String(now),
        limit: "1000",
      }),
    );
    expect(res.status).toBe(200);
    const upstream = mockFetch.mock.calls[0][0] as string;
    expect(upstream).toContain("symbol=PEPEUSDT");
    expect(upstream).toContain(`startTime=${now - 60_000}`);
    expect(upstream).toContain(`endTime=${now}`);
    expect(upstream).toContain("limit=1000");
  });

  test("ignores undeclared parameters", async () => {
    const res = await GET(makeRequest({ symbol: "BTCUSDT", extra: "1", apiKey: "leak" }));
    expect(res.status).toBe(200);
    const upstream = mockFetch.mock.calls[0][0] as string;
    expect(upstream).not.toContain("extra=");
    expect(upstream).not.toContain("apiKey");
  });

  test("preserves an upstream rate-limit status", async () => {
    // @ts-expect-error - mock fetch response for validation tests
    mockFetch.mockResolvedValueOnce({ ok: false, status: 429, text: async () => "{}" });
    const res = await GET(makeRequest({ symbol: "BTCUSDT" }));
    expect(res.status).toBe(429);
  });
});
