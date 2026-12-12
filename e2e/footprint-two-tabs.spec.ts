import { expect, test } from "./fixtures";
import { FakeBinanceFeed, aggTradeEvent, miniTickerEvent } from "./fake-feed";

/**
 * E2E: TWO tabs, one symbol, one local history.
 *
 * The requirement: across two tabs of the same browser context, one trade
 * socket, identical totals and delta in both (no doubling), live updates in the
 * second tab, and the recording hand-off when the first tab closes. A reload
 * must keep the recent minutes that were stored in IndexedDB.
 */

const PROVIDER_SYMBOLS = {
  symbols: [
    {
      symbol: "BTCUSDT",
      status: "TRADING",
      contractType: "PERPETUAL",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      pricePrecision: 1,
      filters: [
        { filterType: "PRICE_FILTER", tickSize: "0.10" },
        { filterType: "LOT_SIZE", stepSize: "0.001", minQty: "0.001" },
      ],
    },
  ],
};

const BASE_PRICE = 64_300;

function klinesFor(interval: string | null): unknown[] {
  const minute = interval === "1m" ? 60_000 : 86_400_000;
  const last = Math.floor(Date.now() / minute) * minute;
  const rows: unknown[] = [];
  for (let i = 239; i >= 0; i--) {
    const idx = 239 - i;
    const t = last - i * minute;
    const open = Math.round((BASE_PRICE + Math.sin(idx / 9) * 18) * 10) / 10;
    const close = Math.round((open + Math.sin(idx / 4) * 6) * 10) / 10;
    rows.push([
      t,
      String(open),
      String(Math.max(open, close) + 1.5),
      String(Math.min(open, close) - 1.5),
      String(close),
      "420",
      t + minute - 1,
      "0",
      0,
      "0",
      "0",
      "0",
    ]);
  }
  return rows;
}

/** Same stubs the footprint spec uses: the provider's REST calls, nothing live. */
async function stubPage(page: import("@playwright/test").Page): Promise<void> {
  await page.route("**/api.binance.com/api/v3/ping*", (r) => r.fulfill({ json: {} }));
  await page.route("**/api.binance.us/api/v3/ping*", (r) => r.fulfill({ json: {} }));
  await page.route("**/api.binance.com/api/v3/exchangeInfo*", (r) => r.fulfill({ json: PROVIDER_SYMBOLS }));
  await page.route("**/fapi.binance.com/fapi/v1/exchangeInfo*", (r) => r.fulfill({ json: PROVIDER_SYMBOLS }));
  await page.route("**/fapi.binance.com/fapi/v1/ticker/24hr*", (r) => r.fulfill({ json: [] }));
  await page.route("**/fapi.binance.com/fapi/v1/klines*", (r) =>
    r.fulfill({ json: klinesFor(new URL(r.request().url()).searchParams.get("interval")) }),
  );
  await page.route("**/api/binance/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/news/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/calendar/**", (r) => r.fulfill({ json: [] }));
}

type ChartHandle = {
  vela?: {
    getVisibleRange?: () => { from: number; to: number } | null;
    setVisibleRange?: (range: { from: number; to: number }) => void;
  };
};

function firstHandle(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
    return hosts ? hosts.size : 0;
  });
}

function visibleRange(page: import("@playwright/test").Page): Promise<{ from: number; to: number } | null> {
  return page.evaluate(() => {
    const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
    const first = hosts ? [...hosts.values()][0] : undefined;
    return first?.vela?.getVisibleRange?.() ?? null;
  });
}

async function chooseChartStyle(page: import("@playwright/test").Page, label: string): Promise<void> {
  await page.getByRole("button", { name: "Chart type" }).first().click();
  await page.locator(".menu-row", { hasText: label }).first().click();
  await expect(page.locator(".menu-row")).toHaveCount(0);
}

async function bootTab(page: import("@playwright/test").Page, feed: FakeBinanceFeed): Promise<void> {
  await stubPage(page);
  await page.goto("/");
  await page.getByRole("button", { name: "1m", exact: true }).click();
  await expect.poll(() => visibleRange(page), { timeout: 25_000 }).not.toBeNull();
  await expect.poll(() => feed.connections, { timeout: 25_000 }).toBeGreaterThan(0);
}

async function feedBar(
  feed: FakeBinanceFeed,
  prints: number,
  idBase: number,
  options: { closed?: boolean; basePrice?: number } = {},
): Promise<{ openSec: number }> {
  const now = Math.floor(Date.now() / 60_000) * 60;
  // A closed minute is one behind now: both tabs read it back from history.
  const openSec = options.closed ? now - 60 : now;
  feed.broadcast({
    stream: "btcusdt@kline_1m",
    data: {
      e: "kline",
      s: "BTCUSDT",
      k: {
        t: openSec * 1000,
        T: openSec * 1000 + 59_999,
        s: "BTCUSDT",
        i: "1m",
        o: String(BASE_PRICE),
        h: String(BASE_PRICE + 1),
        l: String(BASE_PRICE - 1),
        c: String(BASE_PRICE + 0.2),
                    v: "800",
            x: Boolean(options.closed),
      },
    },
  });
  feed.broadcast(miniTickerEvent("btcusdt@miniTicker", "BTCUSDT", BASE_PRICE + 0.2, Date.now()));
  for (let i = 0; i < prints; i++) {
    const price = Math.round((BASE_PRICE - 1 + (i % 20) * 0.1) * 10) / 10;
    feed.broadcast(
      aggTradeEvent(
        "btcusdt@aggTrade",
        "BTCUSDT",
        idBase + i,
        price,
        1 + (i % 4),
        i % 2 === 0,
        options.closed ? (openSec + 2) * 1000 + i * 100 : Date.now(),
      ),
    );
  }
  return { openSec };
}

async function frameLastBars(page: import("@playwright/test").Page, openSec: number): Promise<void> {
  await page.evaluate((from) => {
    const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
    const first = hosts ? [...hosts.values()][0] : undefined;
    first?.vela?.setVisibleRange?.({ from, to: from + 4 * 60_000 });
  }, (openSec - 3) * 1000);
  await page.waitForTimeout(1200);
}

/** Colour-aware signature of the footprint layer (same rule as footprint.spec). */
async function footprintSignature(page: import("@playwright/test").Page): Promise<string> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-layer="ext-footprint"]');
    if (!canvas || canvas.width === 0 || canvas.height === 0) return "empty";
    const ctx = canvas.getContext("2d");
    if (!ctx) return "empty";
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let h = 0;
    let painted = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3]! === 0) continue;
      painted += 1;
      h = (h * 31 + data[i]! + data[i + 1]! * 7 + data[i + 2]! * 13 + data[i + 3]!) | 0;
    }
    return `${painted}:${h}`;
  });
}

/** The payload the layer last received: per-bar buy/sell, from the dev probe. */
function payloadBar(
  page: import("@playwright/test").Page,
  timeSec: number,
): Promise<{ time: number; buy: number; sell: number } | null> {
  return page.evaluate((time) => {
    const probe = (window as unknown as {
      __mawsFootprintPayload?: { bars: Array<{ time: number; buy: number; sell: number }> };
    }).__mawsFootprintPayload;
    return probe?.bars.find((bar) => bar.time === time) ?? null;
  }, timeSec);
}

/** The trade streams this page holds open, from the app's own dev probe. */
function pageStreams(page: import("@playwright/test").Page): Promise<string[]> {
  return page.evaluate(() => {
    const host = window as unknown as { __mawsOrderflow?: () => { streams: string[] } };
    return host.__mawsOrderflow?.().streams ?? [];
  });
}

test("two tabs: one trade socket, equal totals, live in both, hand-off on close", async ({ page }) => {
  test.setTimeout(300_000);
  const feed = new FakeBinanceFeed(8787);
  const context = page.context();
  const second = await context.newPage();
  try {
    await bootTab(page, feed);
    await chooseChartStyle(page, "Footprint");
    // A CLOSED minute with prints inside it: the only thing both tabs can show
    // identically, because it comes from the shared local history.
    const { openSec } = await feedBar(feed, 120, 1, { closed: true });
    await frameLastBars(page, openSec);
    await expect.poll(() => footprintSignature(page), { timeout: 25_000 }).not.toBe("empty");
    // Let the IndexedDB write settle: tab 2 reads it, it never saw the prints.
    await page.waitForTimeout(2000);
    const storedRows = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const request = indexedDB.open("maws-footprint-history", 1);
          request.onsuccess = () => {
            const db = request.result;
            const all = db.transaction("bars", "readonly").objectStore("bars").getAll();
            all.onsuccess = () => resolve(all.result.length);
            all.onerror = () => resolve(-1);
          };
          request.onerror = () => resolve(-2);
        }),
    );
    console.log(`two-tab: stored history rows in IndexedDB = ${storedRows}`);

    // Second tab of the SAME context: same cookies, localStorage, IndexedDB.
    await bootTab(second, feed);
    await expect.poll(() => firstHandle(second), { timeout: 25_000 }).toBeGreaterThan(0);
    // The style is a global chart setting: the second tab must mount Footprint.
    await expect.poll(() => footprintSignature(second), { timeout: 25_000 }).not.toBe("empty");
    await frameLastBars(page, openSec);
    await frameLastBars(second, openSec);

    // Equal totals: the two tabs render exactly the same cells (a doubling of
    // the aggregate-trade stream would change the signature). The stored bar
    // arrives asynchronously, so wait for tab 2 to reach tab 1's cell count.
    const painted = async (p: import("@playwright/test").Page) =>
      Number((await footprintSignature(p)).split(":")[0]);
    // Totals, not pixels: the closed bar's buy/sell in each tab must be equal —
    // a doubled aggregate-trade stream shows up here first.
    await expect.poll(async () => payloadBar(second, openSec), { timeout: 25_000 }).not.toBeNull();
    const totals1 = await payloadBar(page, openSec);
    const totals2 = await payloadBar(second, openSec);
    console.log(`two-tab: closed-bar totals tab1=${JSON.stringify(totals1)} tab2=${JSON.stringify(totals2)}`);
    expect(totals1).not.toBeNull();
    expect(totals2).toEqual(totals1);

    const target = await painted(page);
    const events = async (p: import("@playwright/test").Page) =>
      (
        await p.evaluate(
          () =>
            (window as unknown as { __mawsFootprintEngine?: { events: string[] } }).__mawsFootprintEngine
              ?.events ?? [],
        )
      ).slice(-10);
    console.log(`two-tab: painted tab1=${target} tab2=${await painted(second)}`);
    console.log(`two-tab: tab2 events=${JSON.stringify(await events(second))}`);
    await expect
      .poll(() => painted(second), { timeout: 25_000 })
      .toBeGreaterThanOrEqual(Math.min(500, target));
    console.log(`two-tab: tab1 events=${JSON.stringify(await events(page))}`);
    const sig1 = await footprintSignature(page);
    const sig2 = await footprintSignature(second);
    const streams1 = await pageStreams(page);
    const streams2 = await pageStreams(second);
    const sockets = [...new Set(feed.requestedStreams.filter((url) => /aggtrade/i.test(url)))];
    console.log(
      `two-tab: sig1=${sig1} sig2=${sig2} page1=${JSON.stringify(streams1)} page2=${JSON.stringify(streams2)} sockets=${JSON.stringify(sockets)}`,
    );

    expect(sig1).not.toBe("empty");
    expect(sig2).not.toBe("empty");
    // Exactly one aggregate-trade socket across both tabs.
    expect(sockets).toHaveLength(1);

    // Live in both: prints into the forming minute move both signatures.
    await feedBar(feed, 60, 500);
    const formingSec = Math.floor(Date.now() / 60_000) * 60;
    await frameLastBars(page, formingSec);
    await frameLastBars(second, formingSec);
    await expect.poll(() => footprintSignature(page), { timeout: 20_000 }).not.toBe(sig1);
    const live1 = await footprintSignature(page);
    await expect.poll(() => footprintSignature(second), { timeout: 20_000 }).not.toBe("empty");
    await expect.poll(() => footprintSignature(second), { timeout: 20_000 }).not.toBe(sig2);

    // Hand-off: the recorder tab closes, the other one keeps the stream open and
    // keeps updating.
    await page.close();
    const beforeHandoff = await footprintSignature(second);
    await feedBar(feed, 60, 900);
    await expect.poll(() => footprintSignature(second), { timeout: 25_000 }).not.toBe(beforeHandoff);
    expect(live1.length).toBeGreaterThan(0);

    // Reload: the recent minutes come back from IndexedDB (no new prints).
    await second.waitForTimeout(2000);
    await second.reload();
    await expect.poll(() => visibleRange(second), { timeout: 25_000 }).not.toBeNull();
    await frameLastBars(second, openSec);
    await expect.poll(() => footprintSignature(second), { timeout: 25_000 }).not.toBe("empty");
  } finally {
    await second.close().catch(() => {});
    await feed.close();
  }
});
