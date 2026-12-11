import { expect, test } from "./fixtures";
import { FakeBinanceFeed, aggTradeEvent, miniTickerEvent } from "./fake-feed";

/**
 * E2E: the Footprint chart type actually draws.
 *
 * The chart's data path is Vela's own BinanceProvider (it fetches history and
 * streams klines itself, no MAWS proxy), so this spec stubs the provider's REST
 * endpoints deterministically — exchangeInfo names one futures contract with a
 * 0.10 tick, and klines answers per interval. The fixture's network guard still
 * blocks every real Binance host; these routes only replace the two requests the
 * provider makes with local arrays.
 *
 * The layer paints its own canvas — `canvas[data-layer="ext-footprint"]` — and
 * its DOM notice/tooltip carry `data-testid="footprint-notice"` /
 * `"footprint-tooltip"`.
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
    rows.push([
      t,
      String(open),
      String(high),
      String(low),
      String(close),
      String(300 + (idx % 17) * 11),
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

async function stubProvider(page: import("@playwright/test").Page): Promise<void> {
  await page.route("**/api.binance.com/api/v3/ping*", (r) => r.fulfill({ json: {} }));
  await page.route("**/api.binance.us/api/v3/ping*", (r) => r.fulfill({ json: {} }));
  await page.route("**/api.binance.com/api/v3/exchangeInfo*", (r) =>
    r.fulfill({ json: PROVIDER_SYMBOLS }),
  );
  await page.route("**/fapi.binance.com/fapi/v1/exchangeInfo*", (r) =>
    r.fulfill({ json: PROVIDER_SYMBOLS }),
  );
  await page.route("**/fapi.binance.com/fapi/v1/ticker/24hr*", (r) => r.fulfill({ json: [] }));
  await page.route("**/fapi.binance.com/fapi/v1/klines*", (r) =>
    r.fulfill({ json: klinesFor(new URL(r.request().url()).searchParams.get("interval")) }),
  );
  await page.route("**/api/binance.com/api/v3/klines*", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/binance/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/news/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/calendar/**", (r) => r.fulfill({ json: [] }));
}

type ChartHandle = {
  vela?: {
    getVisibleRange?: () => { from: number; to: number } | null;
    setVisibleRange?: (range: { from: number; to: number }) => void;
    setPriceStyle?: (style: string) => void;
  };
  renderer?: { openSettings?: () => void };
};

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

async function boot(page: import("@playwright/test").Page, feed: FakeBinanceFeed): Promise<void> {
  await stubProvider(page);
  await page.goto("/");
  await expect.poll(() => feed.connections, { timeout: 25_000 }).toBeGreaterThan(0);
  await page.getByRole("button", { name: "1m", exact: true }).click();
  await expect.poll(() => visibleRange(page), { timeout: 25_000 }).not.toBeNull();
  // Unknown styles from a previous test persist: normalise to candles first.
  await chooseChartStyle(page, "Solid candles");
}

/** The forming 1-minute bar, wide enough to hold every print below. */
async function feedBar(feed: FakeBinanceFeed, prints = 120): Promise<{ openSec: number }> {
  const openSec = Math.floor(Date.now() / 60_000) * 60;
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
        x: false,
      },
    },
  });
  feed.broadcast(miniTickerEvent("btcusdt@miniTicker", "BTCUSDT", BASE_PRICE + 0.2, Date.now()));
  for (let i = 0; i < prints; i++) {
    const price = Math.round((BASE_PRICE - 1 + (i % 20) * 0.1) * 10) / 10;
    feed.broadcast(aggTradeEvent("btcusdt@aggTrade", "BTCUSDT", i + 1, price, 1 + (i % 4), i % 2 === 0));
  }
  return { openSec };
}

/** Frame the last few bars so each footprint column is wide enough to read. */
async function frameLastBars(page: import("@playwright/test").Page, openSec: number): Promise<void> {
  await page.evaluate((from) => {
    const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
    const first = hosts ? [...hosts.values()][0] : undefined;
    first?.vela?.setVisibleRange?.({ from, to: from + 4 * 60_000 });
  }, (openSec - 3) * 1000);
  await page.waitForTimeout(1200);
}

async function footprintPixels(page: import("@playwright/test").Page): Promise<number> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-layer="ext-footprint"]');
    if (!canvas || canvas.width === 0 || canvas.height === 0) return 0;
    const ctx = canvas.getContext("2d");
    if (!ctx) return 0;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let painted = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) painted += 1;
    return painted;
  });
}

/**
 * A colour-aware signature of the footprint layer. The pixel COUNT cannot tell
 * Split from Delta or Total (the same cells are filled, only their ink
 * changes), so mode/detail assertions compare this instead.
 */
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

/**
 * Painted-pixel centroid on the footprint layer (the pan/alignment signature).
 *
 * Returns PAGE coordinates (CSS px): the canvas is dpr-scaled, so its pixel
 * grid is converted with its own bounding rect instead of assuming a dpr. The
 * hover test feeds these straight to `page.mouse`, which is why an assumed 2×
 * scale used to send the pointer off the cells.
 */
async function footprintCentroid(page: import("@playwright/test").Page): Promise<{ x: number; y: number; n: number }> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-layer="ext-footprint"]');
    if (!canvas) return { x: 0, y: 0, n: 0 };
    const ctx = canvas.getContext("2d");
    if (!ctx) return { x: 0, y: 0, n: 0 };
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (data[(y * width + x) * 4 + 3]! > 0) {
          sx += x;
          sy += y;
          n += 1;
        }
      }
    }
    if (n === 0) return { x: 0, y: 0, n: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? canvas.width / rect.width : 1;
    const scaleY = rect.height > 0 ? canvas.height / rect.height : 1;
    return { x: rect.left + sx / n / scaleX, y: rect.top + sy / n / scaleY, n };
  });
}

async function openFootprintSettings(page: import("@playwright/test").Page): Promise<void> {
  await page.evaluate(() => {
    const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
    const first = hosts ? [...hosts.values()][0] : undefined;
    first?.renderer?.openSettings?.();
  });
  const tab = page.locator(".vela-sd-tab", { hasText: "Footprint" }).first();
  await expect(tab).toBeVisible({ timeout: 10_000 });
  await tab.click();
}

async function chooseRowOption(
  page: import("@playwright/test").Page,
  rowLabel: string,
  option: string,
): Promise<void> {
  const row = page.locator(".vela-field-row").filter({ hasText: rowLabel }).last();
  await row.locator(".vela-select-trigger").first().click();
  // The option list is a body-portaled popover: click the first VISIBLE option,
  // never a hidden duplicate of the same label elsewhere in the dialog.
  const options = page.getByText(option, { exact: true });
  let clicked = false;
  for (let i = 0; i < (await options.count()); i++) {
    if (await options.nth(i).isVisible()) {
      await options.nth(i).click();
      clicked = true;
      break;
    }
  }
  expect(clicked).toBe(true);
  await expect(row.locator(".vela-select-trigger").first()).toHaveText(option, { timeout: 5_000 });
}

async function closeSettings(page: import("@playwright/test").Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.locator(".vela-sd-tab").first()).toBeHidden({ timeout: 5_000 });
}

test("the footprint grid draws in Split, Delta and Total", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await boot(page, feed);
    await chooseChartStyle(page, "Footprint");
    const { openSec } = await feedBar(feed);
    await frameLastBars(page, openSec);

    await expect.poll(() => footprintPixels(page), { timeout: 20_000 }).toBeGreaterThan(2_000);

    await openFootprintSettings(page);
    const split = await footprintSignature(page);
    expect(Number(split.split(":")[0])).toBeGreaterThan(2_000);
    await chooseRowOption(page, "Mode", "Delta");
    await expect.poll(() => footprintSignature(page), { timeout: 10_000 }).not.toBe(split);
    // A settings edit must not leave the layer blank: both the canvas pixels and
    // the bitmap cache have to come back without waiting for a new print.
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBeGreaterThan(200);
    const delta = await footprintSignature(page);
    await chooseRowOption(page, "Mode", "Total volume");
    await expect.poll(() => footprintSignature(page), { timeout: 10_000 }).not.toBe(delta);
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBeGreaterThan(200);
    await closeSettings(page);

    // Negative control: the same probe finds nothing once the style leaves.
    await chooseChartStyle(page, "Solid candles");
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBe(0);
  } finally {
    await feed.close();
  }
});

test("the large detail draws cell text, and a thinner detail paints less", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await boot(page, feed);
    await chooseChartStyle(page, "Footprint");
    const { openSec } = await feedBar(feed);
    await frameLastBars(page, openSec);

    await openFootprintSettings(page);
    await chooseRowOption(page, "Detail", "Text");
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBeGreaterThan(2_000);
    const text = await footprintSignature(page);
    await chooseRowOption(page, "Detail", "Candle only");
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBeLessThan(Number(text.split(":")[0]));
    const candleOnly = await footprintPixels(page);
    await chooseRowOption(page, "Detail", "Blocks");
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBeGreaterThan(candleOnly);
    await closeSettings(page);
  } finally {
    await feed.close();
  }
});

test("the grid keeps alignment through a pan and passes pointer events through", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await boot(page, feed);
    await chooseChartStyle(page, "Footprint");
    const { openSec } = await feedBar(feed);
    await frameLastBars(page, openSec);
    await expect.poll(() => footprintPixels(page), { timeout: 20_000 }).toBeGreaterThan(2_000);

    const before = await footprintCentroid(page);
    expect(before.n).toBeGreaterThan(2_000);

    const host = page.locator("[data-chart-host]").first();
    const box = await host.boundingBox();
    if (!box) throw new Error("no chart host");
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5 + 140, box.y + box.height * 0.5, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(1200);

    const after = await footprintCentroid(page);
    expect(after.n).toBeGreaterThan(1_000);
    // The same cell block moved right with the pan instead of being left behind.
    expect(after.x - before.x).toBeGreaterThan(40);

    // The layer must never swallow the pointer: the element under a painted cell
    // is the chart surface, not the footprint canvas.
    // `after` is already in page coordinates (see footprintCentroid).
    const hit = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return el ? (el.closest("canvas")?.getAttribute("data-layer") ?? el.tagName) : "none";
    }, { x: Math.round(after.x), y: Math.round(after.y) });
    expect(hit).not.toBe("ext-footprint");
  } finally {
    await feed.close();
  }
});

test("a log price scale shows the notice and falls back to candles", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await boot(page, feed);
    await chooseChartStyle(page, "Footprint");
    const { openSec } = await feedBar(feed);
    await frameLastBars(page, openSec);
    await expect.poll(() => footprintPixels(page), { timeout: 20_000 }).toBeGreaterThan(0);

    await page.evaluate(() => {
      const hosts = (window as unknown as { __mawsCharts?: Map<string, ChartHandle> }).__mawsCharts;
      const first = hosts ? [...hosts.values()][0] : undefined;
      first?.renderer?.openSettings?.();
    });
    // Flip the price scale through the SAME store patch the dialog's echo writes
    // (the Scales select's portaled popover is not stable under the live-edit
    // rebuild, which is a settings-dialog concern, not this behaviour).
    await page.evaluate(() => {
      const store = window as unknown as {
        __mawsAppStore?: { getState: () => { patchChartSettings?: (p: unknown) => void } };
      };
      store.__mawsAppStore?.getState().patchChartSettings?.({ priceScaleMode: "logarithmic" });
    });

    const notice = page.locator('[data-testid="footprint-notice"]');
    await expect(notice).toBeVisible({ timeout: 10_000 });
    await expect(notice).toHaveText(/linear price scale/i);
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBe(0);
  } finally {
    await feed.close();
  }
});

test("a closed bar comes back from local history after a reload", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await boot(page, feed);
    await chooseChartStyle(page, "Footprint");
    // A CLOSED minute bar with prints inside it: the engine hands it to the
    // local store, which is the only source after a reload (no new prints).
    const closedSec = Math.floor(Date.now() / 60_000) * 60 - 60;
    feed.broadcast({
      stream: "btcusdt@kline_1m",
      data: {
        e: "kline",
        s: "BTCUSDT",
        k: {
          t: closedSec * 1000,
          T: closedSec * 1000 + 59_999,
          s: "BTCUSDT",
          i: "1m",
          o: String(BASE_PRICE),
          h: String(BASE_PRICE + 1),
          l: String(BASE_PRICE - 1),
          c: String(BASE_PRICE + 0.2),
          v: "800",
          x: true,
        },
      },
    });
    for (let i = 0; i < 40; i++) {
      const price = Math.round((BASE_PRICE - 1 + (i % 10) * 0.1) * 10) / 10;
      feed.broadcast(
        aggTradeEvent(
          "btcusdt@aggTrade",
          "BTCUSDT",
          900 + i,
          price,
          1 + (i % 4),
          i % 2 === 0,
          (closedSec + 2) * 1000 + i * 100,
        ),
      );
    }
    await expect.poll(() => footprintPixels(page), { timeout: 20_000 }).toBeGreaterThan(0);
    // Let the IndexedDB write settle before the reload.
    await page.waitForTimeout(1500);

    await page.reload();
    await expect.poll(() => visibleRange(page), { timeout: 25_000 }).not.toBeNull();
    // No new prints after the reload: only stored history can paint these cells.
    await frameLastBars(page, closedSec);
    await expect.poll(() => footprintPixels(page), { timeout: 20_000 }).toBeGreaterThan(200);
  } finally {
    await feed.close();
  }
});

test("the Cluster and Ladder views redraw without blanking", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await boot(page, feed);
    await chooseChartStyle(page, "Footprint");
    const { openSec } = await feedBar(feed);
    await frameLastBars(page, openSec);
    await expect.poll(() => footprintPixels(page), { timeout: 20_000 }).toBeGreaterThan(2_000);
    const columns = await footprintSignature(page);

    await openFootprintSettings(page);
    await chooseRowOption(page, "View", "Cluster");
    await expect.poll(() => footprintSignature(page), { timeout: 10_000 }).not.toBe(columns);
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBeGreaterThan(200);
    const cluster = await footprintSignature(page);

    await chooseRowOption(page, "View", "Ladder");
    await expect.poll(() => footprintSignature(page), { timeout: 10_000 }).not.toBe(cluster);
    await expect.poll(() => footprintPixels(page), { timeout: 10_000 }).toBeGreaterThan(200);
    await closeSettings(page);
  } finally {
    await feed.close();
  }
});

test("switching away from Footprint releases the trade socket", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  const streams = () =>
    page.evaluate(() => {
      const host = window as unknown as { __mawsOrderflow?: () => { streams: string[] } };
      return host.__mawsOrderflow?.().streams ?? [];
    });
  try {
    await boot(page, feed);
    await chooseChartStyle(page, "Footprint");
    await feedBar(feed, 10);
    await expect
      .poll(async () => (await streams()).some((s) => s.includes("@aggTrade")), { timeout: 20_000 })
      .toBe(true);

    await chooseChartStyle(page, "Solid candles");
    await expect.poll(async () => (await streams()).length, { timeout: 15_000 }).toBe(0);
    const events = await page.evaluate(
      () =>
        (window as unknown as { __mawsFootprintEngine?: { events: string[] } }).__mawsFootprintEngine
          ?.events ?? [],
    );
    expect(events.some((e) => e.startsWith("suspend"))).toBe(true);
  } finally {
    await feed.close();
  }
});

test("hovering a cell shows buy, sell and delta as text", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await boot(page, feed);
    await chooseChartStyle(page, "Footprint");
    const { openSec } = await feedBar(feed);
    await frameLastBars(page, openSec);
    await expect.poll(() => footprintPixels(page), { timeout: 20_000 }).toBeGreaterThan(2_000);

    const centroid = await footprintCentroid(page);
    const tooltip = page.locator('[data-testid="footprint-tooltip"]');
    // Walk the painted column until a hovered ROW resolves (merged rows are not
    // hit by every Y), then assert the tip's own text. The centroid is in page
    // coordinates and the canvas scales by dpr, so no offset is needed.
    let shown = false;
    for (const dx of [0, 6]) {
      for (let dy = -90; dy <= 90 && !shown; dy += 3) {
        await page.mouse.move(centroid.x + dx, centroid.y + dy);
        await page.mouse.move(centroid.x + dx + 1, centroid.y + dy);
        const text = (await tooltip.textContent()) ?? "";
        shown = text.trim().length > 0;
      }
      if (shown) break;
    }
    await expect(tooltip).toBeVisible({ timeout: 10_000 });
    await expect(tooltip).toContainText(/buy \d/);
    await expect(tooltip).toContainText(/delta [+-]/);
  } finally {
    await feed.close();
  }
});
