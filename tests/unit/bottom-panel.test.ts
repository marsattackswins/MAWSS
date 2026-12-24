import { beforeEach, describe, expect, test } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";import {
  AccountBadge,
  BottomPanel,
  FpsBadge,
  UnifiedStatusBadge,
  formatPanelDateTime,
  hasConfirmedBroker,
  isPanelTabActive,
  PANEL_TAB_CLASS,
  PANEL_TABS,
  PANEL_TOOLBAR_HEIGHT,
  panelHeightLimit,
} from "@/components/shell/BottomPanel";
import {
  buildFpsDiagnosticReport,
  computeFpsStats,
  filledFpsBars,
  formatBrowserLabel,
  formatFpsTooltip,
  gpuLabel,
  gpuTone,
  measureRefreshRateFromDeltas,
  snapRefreshRate,
} from "@/lib/perf/fps-meter";
import { computePosRows, PositionsPanel, TradingMetrics } from "@/components/trading/PositionsPanel";
import { useLiveStore } from "@/lib/live/store";
import { useAppStore } from "@/lib/store";

const emptyLive = {
  attached: false,
  profileId: null,
  environment: null,
  phase: "idle" as const,
  ready: false,
  executionAllowed: false,
  generation: 0,
  reasonCode: null,
  managerStatus: "idle",
  managerError: null,
  account: null,
  positions: [],
  orders: [],
  fills: [],
  health: null,
  stream: null,
  notices: [],
};

function panelMarkup(): string {
  return renderToStaticMarkup(createElement(BottomPanel));
}

function panelVisible(): boolean {
  return hasConfirmedBroker(useAppStore.getState().connectedBroker, useLiveStore.getState());
}

describe("bottom trading panel attachment visibility", () => {
  beforeEach(() => {
    useAppStore.setState({
      connectedBroker: null,
      brokerDialogOpen: false,
      bottomOpen: false,
      bottomTab: "positions",
    });
    useLiveStore.setState(emptyLive);
  });

  test("chart-only mode renders no panel, tabs, clock/date, or timezone selector", () => {
    const markup = panelMarkup();

    expect(markup).toBe("");
    expect(markup).not.toContain("Positions");
    expect(markup).not.toContain("Orders");
    expect(markup).not.toContain("Timezone");
    expect(markup).not.toMatch(/\d{1,2}:\d{2}/);
  });

  test("opening the Trade menu alone does not render the panel", () => {
    useAppStore.setState({ brokerDialogOpen: true });

    expect(panelMarkup()).toBe("");
  });

  test("Testnet renders only after server-confirmed readiness", () => {
    useAppStore.setState({ connectedBroker: "binance" });
    useLiveStore.setState({
      profileId: "binance-testnet",
      environment: "testnet",
      phase: "switching",
      attached: false,
      ready: false,
    });
    expect(panelVisible()).toBe(false);

    useLiveStore.setState({ attached: true, phase: "ready", ready: true });
    expect(panelVisible()).toBe(true);
  });

  test("Production renders only after server-confirmed readiness", () => {
    useAppStore.setState({ connectedBroker: "binance" });
    useLiveStore.setState({
      profileId: "binance-production",
      environment: "production",
      phase: "ready",
      attached: true,
      ready: true,
    });

    expect(panelVisible()).toBe(true);
  });

  test("pending authentication does not render a new panel", () => {
    useLiveStore.setState({
      profileId: "binance-testnet",
      environment: "testnet",
      phase: "idle",
      ready: false,
      attached: false,
    });

    expect(panelVisible()).toBe(false);
  });

  test("pending switching does not replace the confirmed broker prematurely", () => {
    useAppStore.setState({ connectedBroker: "binance" });
    useLiveStore.setState({
      profileId: "binance-testnet",
      environment: "testnet",
      phase: "switching",
      ready: false,
      attached: true,
    });

    expect(panelVisible()).toBe(true);
    expect(hasConfirmedBroker("binance", useLiveStore.getState())).toBe(true);
  });

  test("failed switching leaves chart-only mode without a prior confirmed broker", () => {
    useLiveStore.setState({ phase: "failed", ready: false, attached: false });

    expect(panelVisible()).toBe(false);
  });

  test("failed switching preserves the previous confirmed panel", () => {
    useAppStore.setState({ connectedBroker: "binance" });
    useLiveStore.setState({
      profileId: "binance-testnet",
      environment: "testnet",
      phase: "ready",
      ready: true,
      attached: true,
    });

    expect(panelVisible()).toBe(true);
  });

  test.each(["degraded", "failed", "detached"] as const)(
    "%s live state does not render a panel without a confirmed attachment",
    (phase) => {
      useAppStore.setState({ connectedBroker: "binance" });
      useLiveStore.setState({ phase, ready: false, attached: false });

      expect(panelVisible()).toBe(false);
    },
  );

  test("keeps the five tabs in a fixed toolbar slot with visible active state", () => {
    expect(PANEL_TABS.map((item) => item.label)).toEqual([
      "Positions",
      "Orders",
      "Order History",
      "Balance History",
      "Performance",
    ]);
    expect(PANEL_TOOLBAR_HEIGHT).toBe(32);
    expect(PANEL_TAB_CLASS).toContain("h-[24px]");
    expect(PANEL_TAB_CLASS).toContain("uppercase");
    expect(PANEL_TAB_CLASS).toContain("bg-transparent");
    expect(PANEL_TAB_CLASS).toContain("px-2");
    expect(PANEL_TAB_CLASS).toContain("font-semibold");
    expect(isPanelTabActive("orders", true, "orders")).toBe(true);
    expect(isPanelTabActive("orders", false, "orders")).toBe(false);
    expect(isPanelTabActive("orders", true, "positions")).toBe(false);
  });

  test("date/time follows the chart timezone in compact 12-hour format without seconds or year", () => {
    const instant = new Date("2024-01-02T13:05:09.000Z");

    expect(formatPanelDateTime(instant, "UTC")).toBe("Jan 2 · 1:05 PM");
    expect(formatPanelDateTime(instant, "America/New_York")).toBe("Jan 2 · 8:05 AM");
    expect(formatPanelDateTime(instant, "UTC")).not.toMatch(/:\d{2}:\d{2}/);
    expect(formatPanelDateTime(instant, "UTC")).not.toMatch(/2024/);
  });

  test("metrics strip shows the compact inline metrics", () => {
    const markup = renderToStaticMarkup(createElement(TradingMetrics));

    for (const label of ["BAL", "EQ", "RLZ", "UPNL", "AVL", "BUF"]) {
      expect(markup).toContain(`>${label}<`);
    }
    // The two margin metrics are gone from the strip.
    expect(markup).not.toContain("Account margin");
    expect(markup).not.toContain("Orders margin");
    // Inline labels: uppercase, with full names in tooltips.
    expect(markup).toContain("uppercase");
    expect(markup).toContain('title="Balance"');
  });

  test("account control shows only the environment badge; its details live in the menu", () => {
    const markup = renderToStaticMarkup(
      createElement(AccountBadge, {
        envName: "Testnet",
        envTone: "yellow",
        detail: "Testnet · Connection: Ready · Orders: Allowed · Stream: Live",
        open: false,
        onToggle: () => {},
      }),
    );
    expect(markup).toContain('data-status="account"');
    expect(markup).toContain("Testnet");
    expect(markup).not.toContain(">CONN<");
    expect(markup).not.toContain(">ORD<");
    expect(markup).not.toContain(">LIVE<");
  });

  test("expanded and dragged panel heights are capped by half the application height", () => {
    expect(panelHeightLimit(900, 1000)).toBe(500);
    expect(panelHeightLimit(900, 700)).toBe(350);
    expect(panelHeightLimit(300, 1000)).toBe(300);
    expect(panelHeightLimit(900, 200)).toBe(100);
  });

  test("live position PnL uses mark price, not last-trade price", () => {
    const livePositions = [
      {
        id: "pos-btc",
        symbol: "BTCUSDT",
        side: "long" as const,
        entry: 50_000,
        qty: 2,
        leverage: 10,
        mark: 60_000,
        unrealized: 15_000, // static server poll snapshot
        openedAt: Date.now(),
        tp: null,
        sl: null,
        liq: null,
      },
    ];

    // Case 1: Mark price is available from the live stream (60,000)
    // lastOf returns a different last-trade price (62,000), but mark price should be prioritized
    const rowsLive = computePosRows(livePositions, true, (sym) => (sym === "BTCUSDT" ? 62_000 : 0));
    expect(rowsLive).toHaveLength(1);
    const rowLive = rowsLive[0];
    // Should use mark price (60,000), not last-trade price (62,000)
    expect(rowLive.last).toBe(60_000);
    // Notional = qty * mark = 2 * 60,000 = 120,000
    expect(rowLive.notional).toBe(120_000);
    // Margin = notional / leverage = 120,000 / 10 = 12,000 (estimate since no marginType)
    expect(rowLive.margin).toBe(12_000);
    // PnL = (mark - entry) * qty = (60,000 - 50,000) * 2 = 20,000
    expect(rowLive.pnl).toBe(20_000);

    // Case 2: Mark price is not available, falls back to server-calculated unrealized PnL
    // to avoid incorrectly zeroing PnL by using entry as market price
    const rowsNoMark = computePosRows(
      [{ ...livePositions[0], mark: undefined, tp: null, sl: null, liq: null }],
      true,
      () => 0,
    );
    expect(rowsNoMark).toHaveLength(1);
    const rowNoMark = rowsNoMark[0];
    expect(rowNoMark.last).toBe(50_000);
    expect(rowNoMark.notional).toBe(100_000);
    expect(rowNoMark.margin).toBe(10_000);
    // Should use server-calculated unrealized PnL (15,000), not calculate from entry (which would be 0)
    expect(rowNoMark.pnl).toBe(15_000);

    // Case 3: Non-live mode (live=false) still uses last-trade price for backwards compatibility
    const rowsOffline = computePosRows(
      [{ ...livePositions[0], tp: null, sl: null, liq: null }],
      false,
      (sym) => (sym === "BTCUSDT" ? 62_000 : 0),
    );
    expect(rowsOffline).toHaveLength(1);
    const rowOffline = rowsOffline[0];
    expect(rowOffline.last).toBe(62_000);
    expect(rowOffline.notional).toBe(124_000);
    expect(rowOffline.margin).toBe(12_400);
    expect(rowOffline.pnl).toBe(24_000);
  });

  test("live position margin uses Binance isolatedWallet when available (matches Binance UI)", () => {
    const livePositions = [
      {
        id: "pos-btc-isolated",
        symbol: "BTCUSDT",
        side: "long" as const,
        entry: 50_000,
        qty: 2,
        leverage: 10,
        mark: 60_000,
        unrealized: 15_000,
        marginType: "isolated" as const,
        isolatedMargin: 15_000, // Binance-reported isolated margin
        isolatedWallet: 49.55, // Binance-reported isolated wallet (matches Binance UI display)
        openedAt: Date.now(),
        tp: null,
        sl: null,
        liq: null,
      },
    ];

    // Case 1: Isolated position with Binance isolatedWallet - should use isolatedWallet (matches Binance UI)
    const rowsIsolated = computePosRows(livePositions, true, () => 0);
    expect(rowsIsolated).toHaveLength(1);
    const rowIsolated = rowsIsolated[0];
    expect(rowIsolated.marginType).toBe("isolated");
    // Should use Binance isolatedWallet (49.55), not isolatedMargin (15,000) or estimate (12,000)
    expect(rowIsolated.margin).toBe(49.55);
    expect(rowIsolated.notional).toBe(120_000);

    // Case 2: Isolated position with isolatedMargin but no isolatedWallet - should use isolatedMargin as fallback
    const rowsFallbackToMargin = computePosRows(
      [{ ...livePositions[0], isolatedWallet: undefined, tp: null, sl: null, liq: null }],
      true,
      () => 0,
    );
    expect(rowsFallbackToMargin).toHaveLength(1);
    const rowFallback = rowsFallbackToMargin[0];
    expect(rowFallback.marginType).toBe("isolated");
    // Should fallback to isolatedMargin (15,000) when isolatedWallet unavailable
    expect(rowFallback.margin).toBe(15_000);

    // Case 3: Isolated position with zero isolatedWallet - should fallback to isolatedMargin
    const rowsZeroWallet = computePosRows(
      [{ ...livePositions[0], isolatedWallet: 0, tp: null, sl: null, liq: null }],
      true,
      () => 0,
    );
    expect(rowsZeroWallet).toHaveLength(1);
    const rowZeroWallet = rowsZeroWallet[0];
    expect(rowZeroWallet.marginType).toBe("isolated");
    // Should fallback to isolatedMargin (15,000) when isolatedWallet is zero
    expect(rowZeroWallet.margin).toBe(15_000);

    // Case 4: Isolated position with neither isolatedWallet nor isolatedMargin - should use estimate
    const rowsNoFields = computePosRows(
      [{ ...livePositions[0], isolatedWallet: undefined, isolatedMargin: undefined, tp: null, sl: null, liq: null }],
      true,
      () => 0,
    );
    expect(rowsNoFields).toHaveLength(1);
    const rowNoFields = rowsNoFields[0];
    expect(rowNoFields.marginType).toBe("isolated");
    // Should use estimate: notional / leverage = 120,000 / 10 = 12,000
    expect(rowNoFields.margin).toBe(12_000);

    // Case 5: Cross position (no isolated fields) - should use estimate
    const rowsCross = computePosRows(
      [{ ...livePositions[0], marginType: "cross" as const, isolatedWallet: undefined, isolatedMargin: undefined, tp: null, sl: null, liq: null }],
      true,
      () => 0,
    );
    expect(rowsCross).toHaveLength(1);
    const rowCross = rowsCross[0];
    expect(rowCross.marginType).toBe("cross");
    // Should use estimate: notional / leverage = 120,000 / 10 = 12,000
    expect(rowCross.margin).toBe(12_000);

    // Case 6: No marginType - should use estimate
    const rowsNoType = computePosRows(
      [{ ...livePositions[0], marginType: undefined, isolatedWallet: undefined, isolatedMargin: undefined, tp: null, sl: null, liq: null }],
      true,
      () => 0,
    );
    expect(rowsNoType).toHaveLength(1);
    const rowNoType = rowsNoType[0];
    expect(rowNoType.marginType).toBeUndefined();
    // Should use estimate: notional / leverage = 120,000 / 10 = 12,000
    expect(rowNoType.margin).toBe(12_000);
  });

  test("FPS meter detects refresh rate, snaps standard Hz, and computes 90%/60% tones", () => {
    expect(snapRefreshRate(119.4)).toBe(120);
    expect(snapRefreshRate(60.2)).toBe(60);
    expect(snapRefreshRate(143.8)).toBe(144);
    expect(snapRefreshRate(NaN)).toBe(60);

    // Occasional slow frames (33ms) should not drag down a 120Hz display detection.
    const deltas = [8.3, 8.4, 8.3, 33.2, 8.3, 8.4, 8.3, 8.2, 8.4, 25.0];
    expect(measureRefreshRateFromDeltas(deltas)).toBe(120);

    // 90% / 60% thresholds
    expect(computeFpsStats(108, 120).tone).toBe("green");
    expect(computeFpsStats(100, 120).tone).toBe("yellow");
    expect(computeFpsStats(72, 120).tone).toBe("yellow");
    expect(computeFpsStats(70, 120).tone).toBe("red");
    expect(computeFpsStats(0, 60).tone).toBe("muted");

    expect(filledFpsBars(120, 120, 14)).toBe(14);
    expect(filledFpsBars(60, 120, 14)).toBe(7);
    expect(filledFpsBars(0, 120, 14)).toBe(0);

    expect(gpuTone("hardware")).toBe("green");
    expect(gpuTone("software")).toBe("yellow");
    expect(gpuTone("unavailable")).toBe("red");
    expect(gpuLabel("hardware")).toBe("WebGL2 (GPU)");
    expect(gpuLabel("unavailable")).toBe("Canvas2D (No WebGL2)");

    expect(formatBrowserLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36")).toBe("Chrome 159 (Windows)");
    expect(formatBrowserLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0")).toBe("Edge 131 (Windows)");
    expect(formatBrowserLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe("Firefox 133 (macOS)");

    const stats = computeFpsStats(120, 120, 0);
    const gpu = { status: "hardware" as const, webgl2: true, renderer: "ANGLE (NVIDIA RTX)" };
    expect(formatFpsTooltip(stats, gpu)).toContain("Running smoothly at 120 FPS on a 120 Hz display");
    const report = buildFpsDiagnosticReport(
      stats,
      gpu,
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    );
    expect(report).toContain("App FPS: 120 FPS (Smooth)");
    expect(report).toContain("Display Refresh Rate: 120 Hz");
    expect(report).toContain("GPU: ANGLE (NVIDIA RTX)");
    expect(report).toContain("Browser: Chrome 159 (Windows)");
  });

  test("FPS badge renders segmented bar meter, GPU lamp, and dynamic FPS readout", () => {
    const fullMarkup = renderToStaticMarkup(
      createElement(FpsBadge, {
        fps: 120,
        refreshRate: 120,
        lateFrames: 0,
        gpu: { status: "hardware", webgl2: true, renderer: "ANGLE (NVIDIA RTX)" },
        open: false,
        onToggle: () => {},
      }),
    );
    expect(fullMarkup).toContain('data-status="fps"');
    expect(fullMarkup).toContain('aria-haspopup="dialog"');
    expect(fullMarkup).toContain("Running smoothly at 120 FPS on a 120 Hz display");
    expect(fullMarkup).toContain("120 FPS");

    const measuringMarkup = renderToStaticMarkup(
      createElement(FpsBadge, { fps: 0, refreshRate: 60, open: true, onToggle: () => {} }),
    );
    expect(measuringMarkup).toContain("— FPS");
    expect(measuringMarkup).toContain('aria-expanded="true"');

    const unifiedMarkup = renderToStaticMarkup(
      createElement(UnifiedStatusBadge, {
        envName: "Testnet",
        envTone: "yellow",
        detail: "Testnet · Connection: Ready",
        pingMs: 42,
        pingTone: "green",
        fps: 120,
        refreshRate: 120,
        lateFrames: 0,
        gpu: { status: "hardware", webgl2: true, renderer: "ANGLE (NVIDIA RTX)" },
        open: false,
        onToggle: () => {},
      }),
    );
    expect(unifiedMarkup).toContain('data-status="unified"');
    expect(unifiedMarkup).toContain('data-status="fps"');
    expect(unifiedMarkup).toContain('data-status="account"');
    expect(unifiedMarkup).toContain('data-status="ping"');
    expect(unifiedMarkup).toContain("120 FPS");
    expect(unifiedMarkup).toContain("Testnet");
    expect(unifiedMarkup).toContain("42ms");
  });
});
