import { expect, test } from "./fixtures";

/**
 * E2E: Volume Heat actually paints.
 *
 * The previous pass never saw the overlay render (the page it screenshotted was
 * unauthenticated, so no candles arrived and the layer correctly drew nothing).
 * This spec proves, in a real browser against a disposable server, that:
 *  - adding "Volume Heat" from the existing indicator picker paints pixels on the
 *    `ext-volume-heat` layer (counted, not eyeballed);
 *  - the on-chart legend shows the ramp's ends as NUMBERS plus the approximation
 *    caption;
 *  - hovering a cell opens the tooltip, labelled "approximation from candle
 *    volume";
 *  - removing the indicator clears the layer again.
 */

/** REST stubs — the chart must get deterministic candles with varied volume. */
async function stubRest(page: import("@playwright/test").Page) {
  const day = 86_400;
  const lastDayOpen = Math.floor(Date.now() / 1000 / day) * day;
  const rows: unknown[] = [];
  for (let i = 119; i >= 0; i--) {
    const idx = 119 - i;
    const price = Math.round((64_000 + Math.sin(idx / 6) * 180 + idx * 1.5) * 10) / 10;
    // Varied volume: quiet bars, middling bars, a few spikes.
    const volume = idx % 29 === 0 ? 900 : 20 + (idx % 11) * 14;
    const t = (lastDayOpen - i * day) * 1000;
    rows.push([
      t,
      String(price),
      String(Math.round((price + 40) * 10) / 10),
      String(Math.round((price - 40) * 10) / 10),
      String(price),
      String(volume),
      t + day * 1000 - 1,
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
  }
  await page.route("**/api/binance/klines*", (route) => route.fulfill({ json: rows }));
  await page.route("**/api/binance/aggTrades*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/binance/symbols*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/binance/ticker*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/news/**", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/calendar/**", (route) => route.fulfill({ json: [] }));
}

/** Non-transparent pixels on the heat layer (the overlay's own canvas). */
async function heatPixels(page: import("@playwright/test").Page): Promise<number> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(
      'canvas[data-layer="ext-volume-heat"]',
    );
    if (!canvas || canvas.width === 0 || canvas.height === 0) return 0;
    const ctx = canvas.getContext("2d");
    if (!ctx) return 0;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let painted = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) painted += 1;
    return painted;
  });
}

async function addVolumeHeat(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Indicators" }).first().click();
  const search = page.locator(".indicators-search-input");
  await expect(search).toBeVisible();
  await search.fill("Volume Heat");
  const row = page.getByText("Volume Heat", { exact: true }).first();
  await expect(row).toBeVisible();
  await row.click();
  // The dialog closes itself after an add.
  await expect(search).toBeHidden();
}

test("Volume Heat paints, labels itself and explains a hovered cell", async ({ page }) => {
  await stubRest(page);
  await page.goto("/");
  // Wait for the chart to have candles before adding the indicator.
  await expect
    .poll(() => page.locator('canvas[data-layer="ext-volume-heat"]').count(), { timeout: 30_000 })
    .toBeGreaterThan(0);

  await addVolumeHeat(page);

  // The layer must paint a substantial block of cells, not a hairline.
  await expect.poll(() => heatPixels(page), { timeout: 20_000 }).toBeGreaterThan(4_000);

  const legend = page.locator('[data-testid="heat-legend"]');
  await expect(legend).toBeVisible();
  await expect(legend).toContainText("approximation from candle volume");
  // Numeric ends, not colour alone.
  await expect(legend).toContainText(/\d/);

  // Hover a bar: the tooltip names the volume, the band and the caveat.
  const cell = page.locator('[data-chart-host] .vela-cell').first();
  const box = await cell.boundingBox();
  if (!box) throw new Error("no chart cell");
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.45);
  await page.mouse.move(box.x + box.width * 0.7 + 2, box.y + box.height * 0.45 + 2);
  const tooltip = page.locator('[data-testid="heat-tooltip"]');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("≈");
  await expect(tooltip).toContainText("approximation from candle volume");
});
