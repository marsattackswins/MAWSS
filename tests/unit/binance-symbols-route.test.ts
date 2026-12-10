import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import type { NextRequest } from "next/server";
import { GET } from "@/app/(maws)/api/binance/symbols/route";
import { serverConfig } from "@/lib/server/env/config";
import { createSession, sessionCookieName } from "@/lib/server/auth/session";
import { secureCookieContext } from "@/lib/server/http/guards";

/**
 * The symbols proxy is read-only public exchange metadata. It has always been
 * session-gated and pinned to ONE upstream endpoint; the footprint grid reads
 * `PRICE_FILTER.tickSize` from it, so this test pins that too: the tick travels
 * as the exchange's own decimal string, never a rounded number.
 *
 * Sources: Binance USDⓈ-M exchangeInfo / filters
 * (https://developers.binance.com/docs/derivatives/usds-margined-futures/common-definition).
 */

const mockFetch = jest.fn();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
global.fetch = mockFetch as any;

function operatorCookie(): string {
  const { sessionId } = createSession("symbols-route-test");
  return `${sessionCookieName(secureCookieContext(serverConfig()))}=${sessionId}`;
}

function makeRequest(withCookie = true): NextRequest {
  return {
    nextUrl: new URL("http://localhost:3000/api/binance/symbols"),
    headers: new Headers(withCookie ? { cookie: operatorCookie() } : {}),
  } as NextRequest;
}

const EXCHANGE_INFO = {
  symbols: [
    {
      symbol: "BTCUSDT",
      status: "TRADING",
      contractType: "PERPETUAL",
      quoteAsset: "USDT",
      baseAsset: "BTC",
      filters: [
        { filterType: "PRICE_FILTER", tickSize: "0.10" },
        { filterType: "LOT_SIZE", stepSize: "0.001", minQty: "0.001" },
      ],
    },
    {
      symbol: "ETHUSDT",
      status: "TRADING",
      contractType: "PERPETUAL",
      quoteAsset: "USDT",
      baseAsset: "ETH",
      filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }],
    },
    {
      symbol: "OFFLINEUSDT",
      status: "BREAK",
      contractType: "PERPETUAL",
      quoteAsset: "USDT",
      baseAsset: "OFFLINE",
      filters: [{ filterType: "PRICE_FILTER", tickSize: "0.001" }],
    },
  ],
};

beforeEach(() => {
  mockFetch.mockClear();
  // @ts-expect-error - a mock fetch response is not a real Response
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => EXCHANGE_INFO,
  });
});

describe("binance/symbols route", () => {
  test("rejects an unauthenticated request before contacting the exchange", async () => {
    const res = await GET(makeRequest(false));
    expect(res.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("calls only the public exchangeInfo endpoint", async () => {
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const upstream = mockFetch.mock.calls[0][0] as string;
    expect(upstream).toMatch(/\/fapi\/v1\/exchangeInfo$/);
    expect(new URL(upstream).search).toBe("");
  });

  test("passes the exact PRICE_FILTER tickSize through as a decimal string", async () => {
    const res = await GET(makeRequest());
    const rows = (await res.json()) as Array<{ symbol: string; tick?: string; precision: number }>;
    const btc = rows.find((row) => row.symbol === "BTCUSDT");
    expect(btc?.tick).toBe("0.10");
    expect(btc?.precision).toBe(1);
    expect(rows.find((row) => row.symbol === "ETHUSDT")?.tick).toBe("0.01");
  });

  test("keeps only TRADING USDT perpetuals", async () => {
    const res = await GET(makeRequest());
    const rows = (await res.json()) as Array<{ symbol: string }>;
    expect(rows.map((row) => row.symbol)).toEqual(["BTCUSDT", "ETHUSDT"]);
  });
});
