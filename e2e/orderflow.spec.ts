import { expect, test } from "./fixtures";
import { aggTradeEvent, FakeBinanceFeed, klineRows, miniTickerEvent } from "./fake-feed";

/**
 * E2E: the display-only order flow.
 *
 * The app talks to Binance's public aggregate-trade stream through a direct
 * WebSocket, which playwright.config.ts points at the local FakeBinanceFeed;
 * REST goes through the MAWS proxies, which this spec stubs. No real exchange
 * traffic can happen: the fixture blocks every real Binance host, and this spec
 * asserts the sockets it opened against the app's own dev diagnostics.
 *
 * Covered per feature: the live path, the stale path, and the socket count
 * falling to zero when the panel closes.
 */

const DOCK_TAPE = { name: "Tape" } as const;

async function stubRest(page: import("@playwright/test").Page) {
  await page.route("**/api/binance/klines*", (route) => route.fulfill({ json: klineRows() }));
  // Empty backfill: the forming bar is labelled "since connect".
  await page.route("**/api/binance/aggTrades*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/binance/symbols*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/binance/ticker*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/news/**", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/calendar/**", (route) => route.fulfill({ json: [] }));
}

type Diagnostics = {
  status: string;
  streams: string[];
  openSockets: number;
  socketsOpened: number;
  reconnects: number;
  renewals: number;
  log: Array<{ at: number; event: string; detail: string }>;
};

async function diagnostics(page: import("@playwright/test").Page): Promise<Diagnostics | null> {
  return page.evaluate(() => {
    const host = window as unknown as { __mawsOrderflow?: () => Diagnostics };
    return host.__mawsOrderflow ? host.__mawsOrderflow() : null;
  });
}

/** One chart tick so the chart paints a last price while the spec runs. */
function broadcastChartTick(feed: FakeBinanceFeed, price: number) {
  const time = Math.floor(Date.now() / 1000 / 86_400) * 86_400;
  feed.broadcast({
    stream: "btcusdt@kline_1d",
    data: {
      e: "kline",
      s: "BTCUSDT",
      k: { t: time * 1000, T: time * 1000 + 86_399_999, s: "BTCUSDT", i: "1d", o: "100", h: "101", l: "99", c: String(price), v: "10", x: false },
    },
  });
  feed.broadcast(miniTickerEvent("btcusdt@miniTicker", "BTCUSDT", price, Date.now()));
}

async function openTape(page: import("@playwright/test").Page, feed: FakeBinanceFeed) {
  await page.goto("/");
  await expect.poll(() => feed.connections, { timeout: 20_000 }).toBeGreaterThan(0);
  broadcastChartTick(feed, 100);
  await page.getByRole("button", DOCK_TAPE).click();
  await expect(page.locator('[data-testid="tape-status"]')).toBeVisible();
  await expect(page.locator('[data-testid="orderflow-footer"]')).toBeVisible();
  await expect
    .poll(() => feed.requestedStreams.some((url) => url.includes("@aggTrade")), {
      timeout: 20_000,
      intervals: [250],
    })
    .toBe(true);
}

function sendTrades(
  feed: FakeBinanceFeed,
  trades: ReadonlyArray<{ id: number; qty: number; buyerIsMaker: boolean }>,
  price = 100,
) {
  for (const trade of trades) {
    feed.broadcast(
      aggTradeEvent("btcusdt@aggTrade", "BTCUSDT", trade.id, price, trade.qty, trade.buyerIsMaker),
    );
  }
}

test("order flow tape paints buy and sell prints from the aggregate-trade stream", async ({
  page,
}) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await stubRest(page);
    await openTape(page, feed);

    // Panes carry the perpetual display suffix; the stream still uses the
    // bare contract (`btcusdt@aggTrade`).
    await expect(page.locator('[data-testid="tape-symbol"]')).toHaveText("BTCUSDT.P");

    // Keep re-sending: the first frame can arrive before the tape subscribes.
    await expect
      .poll(
        () => {
          sendTrades(feed, [
            { id: 1, qty: 2, buyerIsMaker: false }, // buyer crossed → Buy
            { id: 2, qty: 1, buyerIsMaker: true }, // seller crossed → Sell
          ]);
          return page.locator('[data-testid="tape-rows"] [data-side="buy"]').count();
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThan(0);

    await expect(page.locator('[data-testid="tape-rows"] [data-side="sell"]').first()).toBeVisible();
    // The side is written, not only coloured.
    await expect(page.locator('[data-testid="tape-rows"]').getByText("Buy").first()).toBeVisible();
    await expect(page.locator('[data-testid="tape-rows"]').getByText("Sell").first()).toBeVisible();

    // The stream is delivering: the status is live, never stale.
    await expect(page.locator('[data-testid="tape-status"]')).toHaveAttribute("data-status", "live");
    await expect(page.locator('[data-testid="orderflow-status"]')).toHaveAttribute(
      "data-status",
      "live",
    );

    // Rolling totals exist for both windows.
    await expect(page.locator('[data-testid="tape-totals-1m"]')).toBeVisible();
    await expect(page.locator('[data-testid="tape-totals-5m"]')).toBeVisible();

    // Delta footer: per-bar delta and CVD, both signed.
    await expect(page.locator('[data-testid="orderflow-bar-delta"]')).toHaveText(/^[+-]/);
    await expect(page.locator('[data-testid="orderflow-cvd"]')).toHaveText(/^[+-]/);
    // An empty REST backfill is labelled honestly, not as a complete bar.
    await expect(page.locator('[data-testid="orderflow-provenance"]')).toHaveText("since connect");
  } finally {
    await feed.close();
  }
});

test("order flow shows an explicit stale state when frames stop", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await stubRest(page);
    await openTape(page, feed);

    // Nothing is broadcast: the socket connects but never delivers, so the
    // panel must say Stale rather than present the empty panel as live.
    await expect(page.locator('[data-testid="tape-status"]')).toHaveAttribute(
      "data-status",
      "stale",
      { timeout: 20_000 },
    );
    await expect(page.locator('[data-testid="orderflow-status"]')).toHaveAttribute(
      "data-status",
      "stale",
    );
    await expect(page.locator('[data-testid="tape-age"]')).toHaveText(/no live prints|ago/);

    // A frame recovers it.
    await expect
      .poll(
        () => {
          sendTrades(feed, [{ id: 100, qty: 1, buyerIsMaker: false }]);
          return page.locator('[data-testid="tape-status"]').getAttribute("data-status");
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBe("live");
  } finally {
    await feed.close();
  }
});

test("order flow closes its sockets when the panel closes", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await stubRest(page);
    await openTape(page, feed);

    await expect
      .poll(async () => (await diagnostics(page))?.openSockets ?? -1, { timeout: 20_000 })
      .toBe(1);
    const opened = await diagnostics(page);
    expect(opened?.streams).toEqual(["!forceOrder@arr", "btcusdt@aggTrade"]);

    // A rail icon folds only its own panel body; the order-flow footer and
    // the socket must go with it.
    await page.getByRole("button", DOCK_TAPE).click();
    await expect(page.locator('[data-testid="orderflow-footer"]')).toHaveCount(0);
    await expect
      .poll(async () => (await diagnostics(page))?.openSockets ?? -1, { timeout: 10_000 })
      .toBe(0);

    const closed = await diagnostics(page);
    expect(closed?.status).toBe("idle");
    expect(closed?.streams).toEqual([]);
    expect(closed?.log.some((entry) => entry.event === "close")).toBe(true);
  } finally {
    await feed.close();
  }
});
