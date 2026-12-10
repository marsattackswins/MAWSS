import { test } from "./fixtures";
import { FakeBinanceFeed, aggTradeEvent, klineEvent, miniTickerEvent } from "./fake-feed";

/**
 * TEMPORARY diagnostic: dump the footprint layer's state at each step of a
 * chart-type settings change, to find why the grid blanks.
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
  const count = 240;
  const last = Math.floor(Date.now() / minute) * minute;
  const rows: unknown[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const idx = count - 1 - i;
    const t = last - i * minute;
    const open = Math.round((BASE_PRICE + Math.sin(idx / 9) * 18) * 10) / 10;
    const close = Math.round((open + Math.sin(idx / 4) * 6) * 10) / 10;
    const high = Math.round((Math.max(open, close) + 1.5) * 10) / 10;
    const low = Math.round((Math.min(open, close) - 1.5) * 10) / 10;
    rows.push([t, String(open), String(high), String(low), String(close), String(300 + (idx % 17) * 11), t + minute - 1, "0", 0, "0", "0", "0"]);
  }
  return rows;
}

async function stubProvider(page: import("@playwright/test").Page): Promise<void> {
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

type ChartHandle = { vela?: { getVisibleRange?: () => unknown; setVisibleRange?: (r: unknown) => void }; renderer?: { openSettings?: () => void } };

function range(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
    const first = hosts ? [...hosts.values()][0] : undefined;
    return first?.vela?.getVisibleRange?.() ?? null;
  });
}

async function chooseChartStyle(page: import("@playwright/test").Page, label: string): Promise<void> {
  await page.getByRole("button", { name: "Chart type" }).first().click();
  await page.locator(".menu-row", { hasText: label }).first().click();
}

async function probe(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const canvases = [...document.querySelectorAll<HTMLCanvasElement>('canvas[data-layer="ext-footprint"]')];
    const out = canvases.map((canvas) => {
      let painted = 0;
      const ctx = canvas.getContext("2d");
      if (ctx && canvas.width > 0 && canvas.height > 0) {
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) painted += 1;
      }
      return {
        w: canvas.width,
        h: canvas.height,
        display: canvas.style.display,
        painted,
      };
    });
    const dbg = (window as unknown as { __fpDbg?: string[] }).__fpDbg ?? [];
    (window as unknown as { __fpDbg?: string[] }).__fpDbg = [];
    const notice = document.querySelector<HTMLElement>('[data-testid="footprint-notice"]');
    const tip = document.querySelector<HTMLElement>('[data-testid="footprint-tooltip"]');
    // Reach the renderer's scene through the chart handle (runtime objects only).
    type AnyRec = Record<string, unknown>;
    const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
    const first = hosts ? ([...hosts.values()][0] as unknown as AnyRec) : undefined;
    const vela = first?.vela as AnyRec | undefined;
    const renderer = (vela?.renderer ?? vela?._renderer ?? first?.renderer) as AnyRec | undefined;
    const scene = renderer?.scene as AnyRec | undefined;
    const nativeData = scene?.nativeData as Map<string, unknown> | undefined;
    let dataInfo: unknown = null;
    let settingsInfo: unknown = null;
    if (nativeData && typeof nativeData.get === "function") {
      const d = nativeData.get("footprint") as AnyRec | undefined;
      dataInfo = d
        ? { kind: d.kind, rev: d.rev, bars: (d.bars as unknown[] | undefined)?.length, tick: d.tick }
        : null;
      settingsInfo = nativeData.get("footprint-settings") ?? null;
    }
    const ext = renderer?.extLayers as Array<AnyRec> | undefined;
    return {
      canvases: out,
      noticeVisible: notice ? getComputedStyle(notice).display !== "none" : null,
      tipText: tip?.textContent ?? null,
      priceStyle: scene?.priceStyle ?? null,
      dataInfo,
      settingsInfo,
      nativeKeys: nativeData && typeof nativeData.keys === "function" ? [...nativeData.keys()] : null,
      ext: ext?.map((l) => ({ id: (l.def as AnyRec)?.id, channel: l.channel, blank: l.blank })),
      engine: (window as unknown as { __mawsFootprintEngine?: { events: string[] } }).__mawsFootprintEngine?.events ?? [],
      dbgTail: dbg.slice(-12),
    };
  });
}

test("diagnose: settings edit blanks the layer", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await stubProvider(page);
    await page.goto("/");
    await new Promise((r) => setTimeout(r, 2000));
    await page.getByRole("button", { name: "1m", exact: true }).click();
    await new Promise((r) => setTimeout(r, 2500));
    await chooseChartStyle(page, "Solid candles");
    await chooseChartStyle(page, "Footprint");

    const openSec = Math.floor(Date.now() / 60_000) * 60;
    feed.broadcast({
      stream: "btcusdt@kline_1m",
      data: {
        e: "kline", s: "BTCUSDT",
        k: { t: openSec * 1000, T: openSec * 1000 + 59_999, s: "BTCUSDT", i: "1m", o: String(BASE_PRICE), h: String(BASE_PRICE + 1), l: String(BASE_PRICE - 1), c: String(BASE_PRICE + 0.2), v: "800", x: false },
      },
    });
    feed.broadcast(miniTickerEvent("btcusdt@miniTicker", "BTCUSDT", BASE_PRICE + 0.2, Date.now()));
    for (let i = 0; i < 120; i++) {
      const price = Math.round((BASE_PRICE - 1 + (i % 20) * 0.1) * 10) / 10;
      feed.broadcast(aggTradeEvent("btcusdt@aggTrade", "BTCUSDT", i + 1, price, 1 + (i % 4), i % 2 === 0));
    }
    await page.evaluate((from) => {
      const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
      const first = hosts ? [...hosts.values()][0] : undefined;
      first?.vela?.setVisibleRange?.({ from, to: from + 4 * 60_000 });
    }, (openSec - 3) * 1000);
    await new Promise((r) => setTimeout(r, 2000));

    console.log("STEP split", JSON.stringify(await probe(page), null, 1));

    await page.evaluate(() => {
      const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
      const first = hosts ? [...hosts.values()][0] : undefined;
      first?.renderer?.openSettings?.();
    });
    const tab = page.locator(".vela-sd-tab", { hasText: "Footprint" }).first();
    await tab.click();
    await new Promise((r) => setTimeout(r, 800));
    console.log("STEP dialog open", JSON.stringify(await probe(page), null, 1));

    const row = page.locator(".vela-field-row").filter({ hasText: "Mode" }).last();
    await row.locator(".vela-select-trigger").first().click();
    const opt = page.getByText("Delta", { exact: true }).first();
    await opt.click();
    await new Promise((r) => setTimeout(r, 1500));
    console.log("STEP delta", JSON.stringify(await probe(page), null, 1));

    // Does one more print bring the grid back?
    for (let i = 0; i < 6; i++) {
      feed.broadcast(aggTradeEvent("btcusdt@aggTrade", "BTCUSDT", 500 + i, BASE_PRICE, 2, true));
    }
    await new Promise((r) => setTimeout(r, 1500));
    console.log("STEP after prints", JSON.stringify(await probe(page), null, 1));
  } finally {
    await feed.close();
  }
});
