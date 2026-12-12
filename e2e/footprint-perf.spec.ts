import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures";
import { FakeBinanceFeed, aggTradeEvent, miniTickerEvent } from "./fake-feed";

/**
 * Footprint perf: candles OFF vs Footprint ON, single and 4-pane, 50 and 200
 * fake trades per second, against a PRODUCTION build (see .pw-perf.config.ts).
 *
 * The browser runs with the frame-rate limit disabled, so the requestAnimation-
 * Frame cadence reflects painting work instead of a fixed vsync clock. A cell is
 * valid only when the footprint layer ACTUALLY DREW in that run: painted pixels
 * above zero on the ext-footprint canvas.
 */

const OUT = path.join(process.env.USERPROFILE ?? ".", "maws-reports");
const RUN_MS = 5000;
const RUNS = process.env.PERF_RUNS ? Math.max(1, Number(process.env.PERF_RUNS)) : 5;
/** `PERF_STYLES=candles` measures the OFF baseline alone (used on an old tree). */
const STYLES = (process.env.PERF_STYLES ?? "candles,footprint").split(",").filter(Boolean);
const SOAK_MS = 10 * 60_000;

const SYMBOLS = {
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

async function stub(page: import("@playwright/test").Page): Promise<void> {
  await page.route("**/api.binance.com/api/v3/ping*", (r) => r.fulfill({ json: {} }));
  await page.route("**/api.binance.us/api/v3/ping*", (r) => r.fulfill({ json: {} }));
  await page.route("**/api.binance.com/api/v3/exchangeInfo*", (r) => r.fulfill({ json: SYMBOLS }));
  await page.route("**/fapi.binance.com/fapi/v1/exchangeInfo*", (r) => r.fulfill({ json: SYMBOLS }));
  await page.route("**/fapi.binance.com/fapi/v1/ticker/24hr*", (r) => r.fulfill({ json: [] }));
  await page.route("**/fapi.binance.com/fapi/v1/klines*", (r) =>
    r.fulfill({ json: klinesFor(new URL(r.request().url()).searchParams.get("interval")) }),
  );
  await page.route("**/api/binance/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/news/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/calendar/**", (r) => r.fulfill({ json: [] }));
}

function streamPrint(feed: FakeBinanceFeed, id: number): void {
  const price = Math.round((BASE_PRICE - 1 + (id % 20) * 0.1) * 10) / 10;
  feed.broadcast(aggTradeEvent("btcusdt@aggTrade", "BTCUSDT", id, price, 1 + (id % 4), id % 2 === 0));
}

/** How many chart cells the workspace currently shows. */
function cellCount(page: import("@playwright/test").Page): Promise<number> {
  return page.evaluate(() => document.querySelectorAll("[data-chart-host] .vela-cell").length);
}

/**
 * Mount `panes` cells of one symbol in `style` by seeding the persisted
 * workspace document before the app boots (the mechanism scripts/perf-pan.mjs
 * uses). Every pane shows the same symbol so all four charts have data.
 */
async function boot(
  page: import("@playwright/test").Page,
  feed: FakeBinanceFeed,
  panes: number,
  style: string,
): Promise<void> {
  await stub(page);
  // Init scripts accumulate; the newest one runs last, so each boot seeds the
  // values of the cell it is about to measure.
  await page.addInitScript(
    ({ count, nextStyle }) => {
      const key = "maws.workspace.v6";
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const state = parsed.state ?? parsed;
      state.layoutCount = count;
      state.chartSettings = { ...(state.chartSettings ?? {}), candleStyle: nextStyle };
      if (Array.isArray(state.panes) && state.panes.length > 0) {
        // Every slot takes the FIRST pane's chart state: a persisted document
        // only carries a live chart on the panes that were on screen, and a
        // slot without one mounts an empty cell (no chart, no layer canvas).
        const first = state.panes[0] as Record<string, unknown>;
        const baseState = (first.velaState ?? {}) as Record<string, unknown>;
        const rendererConfig = (baseState.rendererConfig ?? {}) as Record<string, unknown>;
        const series = (rendererConfig.series ?? {}) as Record<string, unknown>;
        const velaState = {
          ...baseState,
          rendererConfig: { ...rendererConfig, series: { ...series, style: nextStyle } },
        };
        state.panes = state.panes.map((pane: Record<string, unknown>) => ({
          ...pane,
          symbol: first.symbol,
          velaState: { ...velaState },
        }));
      }
      localStorage.setItem(key, JSON.stringify(parsed));
    },
    { count: panes, nextStyle: style },
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto("/");
    if (await page.locator("[data-chart-host]").first().isVisible({ timeout: 30_000 }).catch(() => false)) break;
  }
  // The seed only takes effect on a navigation that follows it: always load a
  // second time, after the app has flushed its own workspace once.
  await page.waitForTimeout(1500);
  await page.reload();
  await page.locator("[data-chart-host]").first().waitFor({ state: "visible", timeout: 30_000 });
  await expect.poll(() => cellCount(page), { timeout: 30_000 }).toBe(panes);
  if (panes > 1) {
    // A 240-bar window in a 757 px cell gives a ~3 px pitch, and the layer's own
    // level-of-detail rule then paints the plain candle (barWidthPx < 3): the
    // footprint canvas stays empty. Frame 40 bars per cell so the grid is what
    // is measured, in every pane.
    await page.evaluate((bars) => {
      const now = Date.now();
      const to = Math.floor(now / 60_000) * 60_000;
      const from = to - (bars - 1) * 60_000;
      const hosts = (
        window as unknown as {
          __mawsCharts?: Map<string, { vela?: { setVisibleRange?: (r: { from: number; to: number }) => void } }>;
        }
      ).__mawsCharts;
      hosts?.forEach((handle) => handle.vela?.setVisibleRange?.({ from, to }));
    }, 40);
    await page.waitForTimeout(1200);
    // The programmatic zoom can be ignored by a freshly mounted cell: fall back
    // to the user's own gesture (a wheel zoom over each cell) until every pane
    // shows few enough bars for the grid.
    // The chart-handle registry is dev-only, so the production build is zoomed
    // with the user's own gesture: three wheel steps over each cell.
    for (let round = 0; round < 3; round += 1) {
      const cells = page.locator("[data-chart-host] .vela-cell");
      const total = await cells.count();
      for (let i = 0; i < total; i += 1) {
        const box = await cells.nth(i).boundingBox();
        if (!box) continue;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, -900);
        await page.waitForTimeout(120);
      }
      await page.waitForTimeout(500);
    }
    console.log(`pane zoom: ${(await cellCount(page))} cells wheel-zoomed`);
  }
  for (let i = 0; i < 40; i++) streamPrint(feed, i + 1);
  await page.waitForTimeout(1500);
}

/** Display cadence: median rAF delta over 1 s, and the rate it implies. */
async function reportRefreshRate(page: import("@playwright/test").Page): Promise<void> {
  const cadence = await page.evaluate(async () => {
    const deltas: number[] = [];
    let last = performance.now();
    await new Promise<void>((resolve) => {
      const tick = (now: number) => {
        deltas.push(now - last);
        last = now;
        if (deltas.length >= 90) resolve();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const sorted = [...deltas].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    return { median, hz: median > 0 ? 1000 / median : 0, dpr: window.devicePixelRatio };
  });
  console.log(
    `display cadence: median rAF ${cadence.median.toFixed(2)}ms → ${cadence.hz.toFixed(1)} Hz (dpr ${cadence.dpr})`,
  );
}

type DrawLevel = "cells" | "fallback" | "none";
type Result = { median: number; p95: number; frames: number; drawn: number; level: DrawLevel };
type Row = Result & { panes: number; style: string; rate: number; run: number };

async function measure(
  page: import("@playwright/test").Page,
  feed: FakeBinanceFeed,
  perSecond: number,
  ms: number,
  firstId: number,
): Promise<Result> {
  await page.evaluate(() => {
    const w = window as unknown as { __fpFrames?: number[]; __fpStop?: boolean };
    w.__fpFrames = [];
    w.__fpStop = false;
    let last = performance.now();
    const loop = (now: number) => {
      (w.__fpFrames as number[]).push(now - last);
      last = now;
      if (!w.__fpStop) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });

  const gap = Math.max(1, Math.round(1000 / perSecond));
  let sent = firstId;
  const timer = setInterval(() => streamPrint(feed, sent++), gap);
  await page.waitForTimeout(ms);
  clearInterval(timer);

  return page.evaluate(() => {
    const w = window as unknown as { __fpFrames?: number[]; __fpStop?: boolean };
    w.__fpStop = true;
    const frames = (w.__fpFrames ?? []).slice(2);
    const sorted = [...frames].sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
    // Every pane has its own layer canvas: sum them, so one hidden or empty
    // pane cannot mask a grid that drew in the others.
    let drawn = 0;
    const canvases = document.querySelectorAll<HTMLCanvasElement>('canvas[data-layer="ext-footprint"]');
    for (const canvas of canvases) {
      const ctx = canvas.getContext("2d");
      if (!ctx || canvas.width === 0 || canvas.height === 0) continue;
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) drawn += 1;
    }
    // Painterly classification: cells drawn, the layer present but showing the
    // plain-candle fallback (pitch too small), or no layer at all.
    const level = drawn > 0 ? "cells" : canvases.length > 0 ? "fallback" : "none";
    return { median: at(0.5), p95: at(0.95), frames: frames.length, drawn, level };
  });
}

test.describe("footprint perf", () => {
  test.describe.configure({ mode: "serial" });

  test("candles OFF vs Footprint ON: single and 4-pane, 50 and 200 trades/s", async ({ page }) => {
    test.setTimeout(900_000);
    const feed = new FakeBinanceFeed(8787);
    const rows: Row[] = [];
    try {
      feed.broadcast(miniTickerEvent("btcusdt@miniTicker", "BTCUSDT", BASE_PRICE + 0.2, Date.now()));
      await boot(page, feed, 1, "candles");
      await reportRefreshRate(page);
      let run = 0;
      const paneSet = process.env.PERF_PANES ? [Number(process.env.PERF_PANES)] : [1, 4];
      for (const panes of paneSet) {
        for (const rate of [50, 200]) {
          for (let i = 0; i < RUNS; i += 1) {
            for (const style of STYLES) {
              await boot(page, feed, panes, style);
              const result = await measure(page, feed, rate, RUN_MS, 100_000 + run * 5000);
              rows.push({ panes, style, rate, run, ...result });
              console.log(
                `cell panes=${panes} rate=${rate} style=${style} run=${i} median=${result.median.toFixed(2)}ms p95=${result.p95.toFixed(2)}ms frames=${result.frames} drawn=${result.drawn} level=${result.level}`,
              );
            }
            run += 1;
          }
        }
      }
      fs.mkdirSync(OUT, { recursive: true });
      fs.writeFileSync(path.join(OUT, "footprint-perf-raw.json"), JSON.stringify(rows, null, 1));
      expect(rows.length).toBe(paneSet.length * 2 * RUNS * STYLES.length);
      const footprintRows = rows.filter((row) => row.style === "footprint");
      // A fallback cell is recorded as `fallback`, never as a pass: this asserts
      // every ON cell actually painted the grid.
      const invalid = footprintRows.filter((row) => row.level !== "cells");
      if (invalid.length > 0) console.log(`INVALID ON cells: ${JSON.stringify(invalid)}`);
      expect(invalid).toHaveLength(0);
    } finally {
      await feed.close();
    }
  });

  test("10-minute soak at 200 trades/s (single pane, Footprint)", async ({ page }) => {
    test.setTimeout(780_000);
    const feed = new FakeBinanceFeed(8787);
    try {
      await boot(page, feed, 1, "footprint");
      const samples: Array<{ at: number; heapMb: number; drawn: number }> = [];
      const started = Date.now();
      let sent = 200_000;
      const timer = setInterval(() => streamPrint(feed, sent++), 5);
      while (Date.now() - started < SOAK_MS) {
        await page.waitForTimeout(30_000);
        const sample = await page.evaluate(() => {
          let drawn = 0;
          for (const canvas of document.querySelectorAll<HTMLCanvasElement>('canvas[data-layer="ext-footprint"]')) {
            const ctx = canvas.getContext("2d");
            if (!ctx || canvas.width === 0 || canvas.height === 0) continue;
            const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
            for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) drawn += 1;
          }
          const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
          return { heapMb: (mem?.usedJSHeapSize ?? 0) / 1e6, drawn };
        });
        const at = Math.round((Date.now() - started) / 1000);
        samples.push({ at, ...sample });
        console.log(`soak t=${at}s heap=${sample.heapMb.toFixed(1)}MB drawn=${sample.drawn}`);
      }
      clearInterval(timer);
      fs.mkdirSync(OUT, { recursive: true });
      fs.writeFileSync(path.join(OUT, "footprint-soak.json"), JSON.stringify(samples, null, 1));
      expect(samples.length).toBeGreaterThan(15);
      expect(Math.max(...samples.map((sample) => sample.drawn))).toBeGreaterThan(0);
    } finally {
      await feed.close();
    }
  });
});
