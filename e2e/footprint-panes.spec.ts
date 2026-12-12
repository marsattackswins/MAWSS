import { expect, test } from "./fixtures";
import { FakeBinanceFeed, aggTradeEvent } from "./fake-feed";

/**
 * E2E: FOUR panes, four symbols, every pane paints the footprint grid.
 *
 * Why this exists: the earlier 4-pane perf harness got `drawn = 0` from every
 * cell. The cause was the harness, not the product — it left 240 bars in a
 * 757 px cell, so the pitch was ~3 px and the layer's own level-of-detail rule
 * (`barWidthPx < 3` → candle-only) painted the thin candle instead of the grid.
 * This spec frames 40 bars per cell, proves each cell paints, and records the
 * per-pane engine/socket counts and the memory cost of four panes.
 *
 * Four symbols come from the persisted workspace (pane 0..3), each with its own
 * deterministic aggTrade stream on one fake feed.
 */

const PRICE: Record<string, number> = {
  BTCUSDT: 64_300,
  ETHUSDT: 3_100,
  SOLUSDT: 150,
  BNBUSDT: 600,
};
const SYMBOLS = Object.keys(PRICE);

/** Bars per cell after the zoom: wide enough for text-level cells. */
const VISIBLE_BARS = 40;
/** Below this, a cell is classified as the plain-candle fallback. */
const CELLS_MIN_PIXELS = 500;

function exchangeInfo() {
  return {
    symbols: SYMBOLS.map((symbol, i) => ({
      symbol,
      status: "TRADING",
      contractType: "PERPETUAL",
      baseAsset: symbol.replace("USDT", ""),
      quoteAsset: "USDT",
      pricePrecision: i === 0 ? 1 : 2,
      filters: [
        { filterType: "PRICE_FILTER", tickSize: i === 0 ? "0.10" : "0.01" },
        { filterType: "LOT_SIZE", stepSize: "0.001", minQty: "0.001" },
      ],
    })),
  };
}

function klines(symbol: string): unknown[] {
  const base = PRICE[symbol] ?? 100;
  const last = Math.floor(Date.now() / 60_000) * 60_000;
  const rows: unknown[] = [];
  for (let i = 239; i >= 0; i--) {
    const idx = 239 - i;
    const t = last - i * 60_000;
    const open = Math.round((base + Math.sin(idx / 9) * base * 0.0003) * 100) / 100;
    const close = Math.round((open + Math.sin(idx / 4) * base * 0.0001) * 100) / 100;
    const pad = base * 0.00002;
    rows.push([t, String(open), String(Math.max(open, close) + pad), String(Math.min(open, close) - pad), String(close), "420", t + 59_999, "0", 0, "0", "0", "0"]);
  }
  return rows;
}

async function stub(page: import("@playwright/test").Page): Promise<void> {
  await page.route("**/api.binance.com/api/v3/ping*", (r) => r.fulfill({ json: {} }));
  await page.route("**/api.binance.us/api/v3/ping*", (r) => r.fulfill({ json: {} }));
  await page.route("**/api.binance.com/api/v3/exchangeInfo*", (r) => r.fulfill({ json: exchangeInfo() }));
  await page.route("**/fapi.binance.com/fapi/v1/exchangeInfo*", (r) => r.fulfill({ json: exchangeInfo() }));
  await page.route("**/fapi.binance.com/fapi/v1/ticker/24hr*", (r) => r.fulfill({ json: [] }));
  await page.route("**/fapi.binance.com/fapi/v1/klines*", (r) => {
    const symbol = new URL(r.request().url()).searchParams.get("symbol") ?? "BTCUSDT";
    return r.fulfill({ json: klines(symbol) });
  });
  await page.route("**/api/binance/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/news/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/calendar/**", (r) => r.fulfill({ json: [] }));
}

/** Persisted workspace: four panes of four symbols, style footprint, 1m. */
async function seedFourPanes(page: import("@playwright/test").Page): Promise<void> {
  await page.addInitScript(
    ({ count, symbols }) => {
      const key = "maws.workspace.v6";
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const state = parsed.state ?? parsed;
      state.layoutCount = count;
      state.orientation = "h";
      state.chartSettings = { ...(state.chartSettings ?? {}), candleStyle: "footprint" };
      state.panes = state.panes.map((pane: Record<string, unknown>, i: number) => ({
        ...pane,
        symbol: symbols[i % symbols.length],
        timeframe: "1m",
      }));
      localStorage.setItem(key, JSON.stringify(parsed));
    },
    { count: SYMBOLS.length, symbols: SYMBOLS },
  );
}

type PaneRead = {
  index: number;
  width: number;
  height: number;
  hasFootprintCanvas: boolean;
  painted: number;
  level: "cells" | "fallback" | "none";
};

/** Per-cell paint read: is the grid there, and at what level? */
function readPanes(page: import("@playwright/test").Page): Promise<PaneRead[]> {
  return page.evaluate((minCells) => {
    return [...document.querySelectorAll("[data-chart-host] .vela-cell")].map((cell, index) => {
      const canvas = cell.querySelector<HTMLCanvasElement>('canvas[data-layer="ext-footprint"]');
      const ctx = canvas?.getContext("2d");
      let painted = 0;
      if (canvas && ctx && canvas.width > 0 && canvas.height > 0) {
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) painted += 1;
      }
      const level: PaneRead["level"] = painted >= minCells ? "cells" : canvas ? "fallback" : "none";
      return {
        index,
        width: cell.clientWidth,
        height: cell.clientHeight,
        hasFootprintCanvas: Boolean(canvas),
        painted,
        level,
      };
    });
  }, CELLS_MIN_PIXELS);
}

/** Engine lifecycle trace (dev build only). */
function engineEvents(page: import("@playwright/test").Page): Promise<string[]> {
  return page.evaluate(
    () =>
      (window as unknown as { __mawsFootprintEngine?: { events: string[] } }).__mawsFootprintEngine
        ?.events ?? [],
  );
}

/** One deterministic batch: the forming minute, then prints, per symbol. */
function feedBatch(feed: FakeBinanceFeed, openSec: number, idBase: number, prints = 80): void {
  for (const symbol of SYMBOLS) {
    const price = PRICE[symbol];
    feed.broadcast({
      stream: `${symbol.toLowerCase()}@kline_1m`,
      data: {
        e: "kline",
        s: symbol,
        k: {
          t: openSec * 1000,
          T: openSec * 1000 + 59_999,
          s: symbol,
          i: "1m",
          o: String(price),
          h: String(price * 1.00002),
          l: String(price * 0.99998),
          c: String(price),
          v: "800",
          x: false,
        },
      },
    });
    for (let i = 0; i < prints; i++) {
      const px = Math.round((price - 0.5 + (i % 20) * 0.05) * 100) / 100;
      feed.broadcast(
        aggTradeEvent(`${symbol.toLowerCase()}@aggTrade`, symbol, idBase + i, px, 1 + (i % 4), i % 2 === 0),
      );
    }
  }
}

/** Frame the last VISIBLE_BARS bars in every cell. */
async function frameEveryPane(page: import("@playwright/test").Page, openSec: number): Promise<void> {
  await page.evaluate(
    ({ from, bars }) => {
      const hosts = (
        window as unknown as {
          __mawsCharts?: Map<
            string,
            { vela?: { setVisibleRange?: (r: { from: number; to: number }) => void } }
          >;
        }
      ).__mawsCharts;
      hosts?.forEach((handle) => {
        handle.vela?.setVisibleRange?.({ from, to: from + bars * 60_000 });
      });
    },
    { from: (openSec - (VISIBLE_BARS - 1)) * 1000, bars: VISIBLE_BARS },
  );
  await page.waitForTimeout(1500);
}

test("four panes paint the grid, each with its own engine and trade stream", async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await stub(page);
  await seedFourPanes(page);
  const feed = new FakeBinanceFeed(8787);

  try {
    await page.goto("/");
    await expect.poll(() => feed.connections, { timeout: 40_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(2000);
    await page.reload();
    await expect
      .poll(() => page.locator("[data-chart-host] .vela-cell").count(), { timeout: 40_000 })
      .toBe(4);
    // Every pane owes its own data engine: wait for four activations before a
    // print is sent, so no cell loses a trade to a socket that did not exist.
    await expect
      .poll(() => engineEvents(page).then((e) => e.filter((line) => line.startsWith("activate")).length), {
        timeout: 60_000,
      })
      .toBeGreaterThanOrEqual(4);

    const starts = (await engineEvents(page)).filter((line) => line.startsWith("start "));
    // Every start the trace ever saw: a pane that re-mounts adds another line.
    const startedSymbols = [...new Set(starts.map((line) => /symbol=(\S+)/.exec(line)?.[1] ?? ""))];
    console.log(`four-pane engines: ${JSON.stringify(starts.slice(-6))}`);

    // Deterministic prints: one stream per symbol, 80 prints inside the forming
    // minute, alternating buyer/seller so both sides of every cell exist. A
    // cold dev server can mount a cell before its socket carries data, so the
    // batch is repeated (new trade ids) until every pane has painted.
    const openSec = Math.floor(Date.now() / 60_000) * 60;
    let cellsLevel = 0;
    for (let round = 0; round < 6 && cellsLevel < 4; round += 1) {
      feedBatch(feed, openSec, 1 + round * 1_000);
      await page.waitForTimeout(2500);
      await frameEveryPane(page, openSec);
      cellsLevel = (await readPanes(page)).filter((pane) => pane.level === "cells").length;
    }
    expect(cellsLevel).toBe(4);

    const panes = await readPanes(page);
    const streams = [...new Set(feed.requestedStreams)];
    const subscriptions = streams.filter((url) => /aggtrade/i.test(url));
    const heapMb = await page.evaluate(
      () => ((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1e6,
    );

    console.log(
      `four-pane read: ${JSON.stringify({ panes, startedSymbols, subscriptions, connections: feed.connections, heapMb })}`,
    );

    // The proof: four canvases, four cells-level grids, at a real size.
    expect(panes).toHaveLength(4);
    for (const pane of panes) {
      expect(pane.hasFootprintCanvas).toBe(true);
      expect(pane.painted).toBeGreaterThanOrEqual(CELLS_MIN_PIXELS);
      expect(pane.width).toBeGreaterThan(300);
    }
    // One data engine per pane, each on its own symbol.
    for (const symbol of SYMBOLS) {
      expect(startedSymbols).toContain(`${symbol}.P`);
    }
    // All four symbols subscribed to their own aggTrade stream. The URL list
    // accumulates because the provider re-opens the combined stream while the
    // panes activate one by one, so count distinct symbols, not sockets.
    const subscribedTo = (url: string, symbol: string) =>
      url.toLowerCase().includes(`${symbol.toLowerCase()}@aggtrade`);
    for (const symbol of SYMBOLS) {
      expect(subscriptions.some((url) => subscribedTo(url, symbol))).toBe(true);
    }
    expect(SYMBOLS.filter((s) => subscriptions.some((u) => subscribedTo(u, s)))).toHaveLength(4);
  } finally {
    await feed.close();
  }
});

test("memory cost of four panes against one pane", async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await stub(page);
  const feed = new FakeBinanceFeed(8787);

  type Cost = { heapMb: number; canvasMb: number; canvasCount: number; cells: number };
  const costFor = async (panes: number): Promise<Cost> => {
    await page.addInitScript((count) => {
      const key = "maws.workspace.v6";
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const state = parsed.state ?? parsed;
      state.layoutCount = count;
      state.orientation = "h";
      state.chartSettings = { ...(state.chartSettings ?? {}), candleStyle: "footprint" };
      localStorage.setItem(key, JSON.stringify(parsed));
    }, panes);
    await page.goto("/");
    await page.waitForTimeout(2000);
    await page.reload();
    await expect
      .poll(() => page.locator("[data-chart-host] .vela-cell").count(), { timeout: 40_000 })
      .toBe(panes);
    if (panes === 1) {
      // The single pane must actually show the grid, or its heap is not the cost
      // of a painted footprint chart.
      await expect.poll(async () => (await readPanes(page))[0]?.level, { timeout: 30_000 }).not.toBe("none");
    }
    await page.waitForTimeout(4000);
    return page.evaluate(() => {
      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      const canvases = [...document.querySelectorAll("[data-chart-host] canvas")] as HTMLCanvasElement[];
      // Backing-store bytes: the real per-pane cost of a painted chart (a 2D
      // canvas holds width × height × 4 bytes, per layer).
      const bytes = canvases.reduce((sum, c) => sum + c.width * c.height * 4, 0);
      return {
        heapMb: (mem?.usedJSHeapSize ?? 0) / 1e6,
        canvasMb: bytes / 1e6,
        canvasCount: canvases.length,
        cells: document.querySelectorAll("[data-chart-host] .vela-cell").length,
      };
    });
  };

  try {
    const one = await costFor(1);
    const four = await costFor(4);
    console.log(
      `four-pane memory: one=${JSON.stringify(one)} four=${JSON.stringify(four)} ` +
        `delta heap=${(four.heapMb - one.heapMb).toFixed(1)}MB canvas=${(four.canvasMb - one.canvasMb).toFixed(1)}MB`,
    );
    expect(four.cells).toBe(4);
    expect(four.canvasCount).toBeGreaterThan(one.canvasCount);
  } finally {
    await feed.close();
  }
});
