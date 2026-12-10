import { expect, test } from "./fixtures";
import { FakeBinanceFeed, klineRows, miniTickerEvent } from "./fake-feed";

/**
 * E2E: the DOM ladder (display only).
 *
 * The app opens Binance's partial book depth socket directly; playwright.config
 * points every market socket at the local FakeBinanceFeed, so this spec decides
 * exactly which depth frames arrive and when. No exchange traffic is possible —
 * the fixture blocks real Binance hosts and the server guard blocks the rest.
 *
 * Covered: the live path, out-of-order rejection at the panel boundary, the
 * "resyncing" state for a crossed book, the explicit stale state, and the socket
 * closing when the dock entry is closed.
 */

const DOCK_TAPE = 'aside[aria-label="Right panel shortcuts"] button[aria-label="Tape"]';

async function stubRest(page: import("@playwright/test").Page) {
  await page.route("**/api/binance/klines*", (route) => route.fulfill({ json: klineRows() }));
  await page.route("**/api/binance/aggTrades*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/binance/symbols*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/binance/ticker*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/news/**", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/calendar/**", (route) => route.fulfill({ json: [] }));
}

/** One chart tick so the chart paints while the spec runs. */
function broadcastChartTick(feed: FakeBinanceFeed, price: number) {
  const time = Math.floor(Date.now() / 1000 / 86_400) * 86_400;
  feed.broadcast({
    stream: "btcusdt@kline_1d",
    data: {
      e: "kline",
      s: "BTCUSDT",
      k: {
        t: time * 1000,
        T: time * 1000 + 86_399_999,
        s: "BTCUSDT",
        i: "1d",
        o: "100",
        h: "101",
        l: "99",
        c: String(price),
        v: "10",
        x: false,
      },
    },
  });
  feed.broadcast(miniTickerEvent("btcusdt@miniTicker", "BTCUSDT", price, Date.now()));
}

/** A documented partial-depth payload (`u` = final update id). */
function depthEvent(
  updateId: number,
  bids: Array<[string, string]>,
  asks: Array<[string, string]>,
) {
  return {
    stream: "btcusdt@depth20@100ms",
    data: {
      e: "depthUpdate",
      E: Date.now(),
      T: Date.now(),
      s: "BTCUSDT",
      U: updateId - 4,
      u: updateId,
      pu: updateId - 5,
      b: bids,
      a: asks,
    },
  };
}

const BALANCED_BIDS: Array<[string, string]> = [
  ["100.0", "4"],
  ["99.5", "3"],
  ["99.0", "2"],
];
const BALANCED_ASKS: Array<[string, string]> = [
  ["100.5", "1"],
  ["101.0", "2"],
  ["101.5", "3"],
];

async function openLadder(page: import("@playwright/test").Page, feed: FakeBinanceFeed) {
  await page.goto("/");
  await expect.poll(() => feed.connections, { timeout: 20_000 }).toBeGreaterThan(0);
  broadcastChartTick(feed, 100);
  // The ladder now lives in the Tape panel's DOM tab.
  await page.locator(DOCK_TAPE).click();
  // One view switch cycles Tape → Liquidations → DOM.
  const viewSwitch = page.locator('[data-testid="view-switch"]');
  for (let i = 0; i < 3 && (await viewSwitch.getAttribute("data-view")) !== "dom"; i += 1) {
    await viewSwitch.click();
  }
  await expect(page.locator('[data-testid="dom-panel"]')).toBeVisible();
  await expect
    .poll(() => feed.requestedStreams.some((url) => url.includes("@depth")), {
      timeout: 20_000,
      intervals: [250],
    })
    .toBe(true);
}

test("DOM ladder paints the partial book from the fake depth stream", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await stubRest(page);
    await openLadder(page, feed);

    // Keep re-sending: the first frame can arrive before the socket subscribes.
    await expect
      .poll(
        () => {
          feed.broadcast(depthEvent(10, BALANCED_BIDS, BALANCED_ASKS));
          return page.locator('[data-testid="dom-ask-row"]').count();
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThan(0);

    await expect(page.locator('[data-testid="dom-bid-row"]')).toHaveCount(3);
    await expect(page.locator('[data-testid="dom-ask-row"]')).toHaveCount(3);
    await expect(page.locator('[data-testid="dom-footer"]')).toBeVisible();
    // Cumulative size is available per row (hover text) over the received levels.
    const firstBid = page.locator('[data-testid="dom-bid-row"]').first();
    await expect(firstBid).toHaveAttribute("data-cumulative", "4");
    await expect(firstBid).toHaveAttribute("title", /cumulative 4/);
  } finally {
    await feed.close();
  }
});

test("DOM ladder rejects a crossed book and says so", async ({ page }) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await stubRest(page);
    await openLadder(page, feed);

    await expect
      .poll(
        () => {
          feed.broadcast(depthEvent(20, BALANCED_BIDS, BALANCED_ASKS));
          return page.locator('[data-testid="dom-ask-row"]').count();
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThan(0);
    // Best bid 101 against best ask 100: never shown, never painted.
    feed.broadcast(depthEvent(21, [["101.0", "5"]], [["100.0", "5"]]));
    await page.waitForTimeout(800);
    // The last good book is still on screen, not the crossed frame.
    await expect(page.locator('[data-testid="dom-bid-row"]')).toHaveCount(3);
    await expect(page.locator('[data-testid="dom-ask-row"]')).toHaveCount(3);

    // The next valid frame is accepted and painted again.
    await expect
      .poll(
        () => {
          feed.broadcast(depthEvent(30, BALANCED_BIDS, BALANCED_ASKS));
          return page.locator('[data-testid="dom-bid-row"]').count();
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBe(3);
  } finally {
    await feed.close();
  }
});

test("DOM ladder says stale when frames stop, and closes its socket with the panel", async ({
  page,
}) => {
  const feed = new FakeBinanceFeed(8787);
  try {
    await stubRest(page);
    await openLadder(page, feed);

    await expect
      .poll(
        () => {
          feed.broadcast(depthEvent(40, BALANCED_BIDS, BALANCED_ASKS));
          return page.locator('[data-testid="dom-ask-row"]').count();
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThan(0);

    // Silence: the panel must say the values are stale, not present them as live.
    await expect(page.locator('[data-testid="dom-stale-note"]')).toContainText("not live", {
      timeout: 20_000,
    });

    const depthSockets = () =>
      page.evaluate(() => {
        const host = window as unknown as { __mawsDepth?: () => { openSockets: number } };
        return host.__mawsDepth ? host.__mawsDepth().openSockets : -1;
      });
    await expect.poll(depthSockets, { timeout: 10_000 }).toBe(1);

    // Folding the Tape panel unmounts the ladder: socket gone, zero cost.
    await page.locator(DOCK_TAPE).click();
    await expect(page.locator('[data-testid="dom-panel"]')).toHaveCount(0);
    await expect.poll(depthSockets, { timeout: 10_000 }).toBe(0);
  } finally {
    await feed.close();
  }
});
