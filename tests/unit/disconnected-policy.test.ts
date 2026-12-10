import {
  ALLOWED_REQUESTS,
  isDeclaredMarketSocket,
  parseGuardLog,
  violations,
  type GuardEntry,
} from "../../e2e/disconnected-policy";

/**
 * Unit coverage for the disconnected network policy: the guard-log format the
 * e2e server writes, and the allowlist rules that decide what a Disconnected
 * app may send. Runs in Jest because it needs no browser or server.
 */

const FAPI = "https://fapi.binance.com";

function entry(over: Partial<GuardEntry> = {}): GuardEntry {
  return {
    at: "2026-01-01T00:00:00.000Z",
    kind: "fetch",
    url: `${FAPI}/fapi/v1/ticker/24hr?symbol=BTCUSDT`,
    method: "GET",
    hasApiKey: false,
    hasSignature: false,
    ...over,
  };
}

describe("parseGuardLog", () => {
  it("parses the structured line the server guard writes", () => {
    const entries = parseGuardLog(
      [
        "blocked 2026-01-01T00:00:00.000Z fetch https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT method=GET auth=0 sig=0",
        "blocked 2026-01-01T00:00:01.000Z https https://fapi.binance.com/fapi/v1/exchangeInfo method=GET auth=1 sig=0",
        "blocked 2026-01-01T00:00:02.000Z websocket wss://fstream.binance.com/ws method=- auth=0 sig=0",
      ].join("\r\n"),
    );

    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      kind: "fetch",
      method: "GET",
      url: `${FAPI}/fapi/v1/klines?symbol=BTCUSDT`,
      hasApiKey: false,
      hasSignature: false,
    });
    expect(entries[1]).toMatchObject({ kind: "https", hasApiKey: true });
    expect(entries[2]).toMatchObject({ kind: "websocket", method: "-" });
  });

  it("tolerates an older line without the trailing fields", () => {
    const [entry] = parseGuardLog(
      "blocked 2026-01-01T00:00:00.000Z fetch https://fapi.binance.com/fapi/v1/time",
    );
    expect(entry).toMatchObject({ method: "GET", hasApiKey: false, hasSignature: false });
  });

  it("ignores anything that is not a guard record", () => {
    expect(parseGuardLog("[server-network-guard] active — hosts blocked\n\n")).toEqual([]);
  });
});

describe("violations", () => {
  it("accepts the public market reads a Disconnected app needs", () => {
    const entries: GuardEntry[] = [
      entry(),
      entry({ url: `${FAPI}/fapi/v1/klines?symbol=BTCUSDT&interval=1d&limit=500` }),
      entry({ url: `${FAPI}/fapi/v1/exchangeInfo` }),
      entry({ url: `${FAPI}/fapi/v1/time` }),
      entry({ url: `${FAPI}/fapi/v1/premiumIndex?symbol=BTCUSDT` }),
      entry({
        kind: "https",
        method: "POST",
        url: "https://www.binance.com/bapi/futures/v1/public/future/common/get-symbol-logo",
      }),
      entry({
        url: "https://www.binance.com/bapi/composite/v1/public/marketing/symbol/list?x=1",
      }),
      entry({ url: `${FAPI}/fapi/v1/aggTrades?symbol=BTCUSDT&limit=1000` }),
    ];
    expect(violations(entries)).toEqual([]);
  });

  it("accepts only the declared public aggTrade sockets", () => {
    expect(
      isDeclaredMarketSocket("wss://fstream.binance.com/market/ws/btcusdt@aggTrade"),
    ).toBe(true);
    expect(
      isDeclaredMarketSocket(
        "wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade/ethusdt@aggTrade",
      ),
    ).toBe(true);
    expect(
      violations([
        entry({
          kind: "websocket",
          method: "-",
          url: "wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade",
        }),
      ]),
    ).toEqual([]);
  });

  it("accepts only the declared partial-depth socket families", () => {
    const accepted = [
      "wss://fstream.binance.com/public/ws/btcusdt@depth20@100ms",
      "wss://fstream.binance.com/public/ws/btcusdt@depth5",
      "wss://fstream.binance.com/public/ws/ethusdt@depth10@500ms",
      "wss://fstream.binance.com/public/stream?streams=btcusdt@depth20@100ms",
    ];
    for (const url of accepted) {
      expect(isDeclaredMarketSocket(url)).toBe(true);
      expect(violations([entry({ kind: "websocket", method: "-", url })])).toEqual([]);
    }
  });

  it("rejects any other socket while disconnected", () => {
    const rejected = [
      "wss://fstream.binance.com/ws",
      // The unrouted path only receives Public streams, so an aggTrade socket
      // there would silently deliver nothing.
      "wss://fstream.binance.com/ws/btcusdt@aggTrade",
      // Depth belongs to /public; the tape's /market path would stay silent.
      "wss://fstream.binance.com/market/ws/btcusdt@depth20@100ms",
      // Undocumented level counts and speeds are typos, not streams.
      "wss://fstream.binance.com/public/ws/btcusdt@depth",
      "wss://fstream.binance.com/public/ws/btcusdt@depth50",
      "wss://fstream.binance.com/public/ws/btcusdt@depth20@50ms",
      // And the tape's stream does not belong on /public.
      "wss://fstream.binance.com/public/ws/btcusdt@aggTrade",
      "wss://fstream.binance.com/market/ws/btcusdt@aggTrade/ethusdt@depth",
      "wss://fstream.binance.com/market/ws/BTCUSDT@aggTrade",
      "wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade/btcusdt@depth",
      "wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade&extra=1",
      "wss://fstream.binance.com/private/ws/btcusdt@aggTrade",
      "wss://api.binance.com/market/ws/btcusdt@aggTrade",
    ];
    for (const url of rejected) {
      expect(isDeclaredMarketSocket(url)).toBe(false);
      expect(
        violations([entry({ kind: "websocket", method: "-", url })]).join("\n"),
      ).toMatch(/undeclared socket/);
    }
  });

  it("rejects an authenticated or signed request", () => {
    expect(violations([entry({ hasApiKey: true })])).toContain(
      `API key sent while disconnected: FETCH GET ${FAPI}/fapi/v1/ticker/24hr?symbol=BTCUSDT`,
    );
    expect(violations([entry({ hasSignature: true })])).toContain(
      `signed request while disconnected: FETCH GET ${FAPI}/fapi/v1/ticker/24hr?symbol=BTCUSDT`,
    );
  });

  it("rejects Demo Trading hosts and listenKey/account endpoints", () => {
    expect(
      violations([entry({ url: "https://demo-fapi.binance.com/fapi/v1/time" })]).join("\n"),
    ).toMatch(/Demo Trading host/);
    expect(
      violations([entry({ url: `${FAPI}/fapi/v1/listenKey` })]).join("\n"),
    ).toMatch(/private\/account endpoint/);
    expect(
      violations([entry({ url: `${FAPI}/fapi/v1/positionRisk` })]).join("\n"),
    ).toMatch(/private\/account endpoint/);
  });

  it("rejects a public path used with the wrong verb or outside the allowlist", () => {
    expect(violations([entry({ method: "POST" })]).join("\n")).toMatch(/undeclared request/);
    expect(
      violations([entry({ url: `${FAPI}/fapi/v1/depth?symbol=BTCUSDT` })]).join("\n"),
    ).toMatch(/undeclared request/);
    expect(
      violations([entry({ url: "https://api.binance.com/api/v3/ticker/24hr" })]).join("\n"),
    ).toMatch(/undeclared request/);
  });

  it("declares only the endpoints the disconnected app actually needs", () => {
    expect(ALLOWED_REQUESTS.map((rule) => rule.name)).toEqual([
      "exchangeInfo",
      "ticker24hr",
      "klines",
      "time",
      "premiumIndex",
      "aggTrades",
      "aggTrade-stream",
      "partial-depth-stream",
      "symbol-logo",
      "public-bapi",
    ]);
  });

  it("rejects an aggregate-trades read with the wrong verb", () => {
    expect(
      violations([
        entry({ method: "POST", url: `${FAPI}/fapi/v1/aggTrades?symbol=BTCUSDT` }),
      ]).join("\n"),
    ).toMatch(/undeclared request/);
  });
});
