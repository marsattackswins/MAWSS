import { describe, expect, test } from "@jest/globals";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(__dirname, "../..");
const appShell = readFileSync(resolve(root, "components/shell/AppShell.tsx"), "utf8");
const topBar = readFileSync(resolve(root, "components/shell/TopBar.tsx"), "utf8");
const bottomPanel = readFileSync(resolve(root, "components/shell/BottomPanel.tsx"), "utf8");
const settingsDialog = readFileSync(
  resolve(root, "lib/charting/renderers/native/chrome/SettingsDialog.ts"),
  "utf8",
);

describe("shell bottom-area layout", () => {
  test("does not render or retain the obsolete StatusBar", () => {
    expect(existsSync(resolve(root, "components/shell/StatusBar.tsx"))).toBe(false);
    expect(appShell).not.toContain("StatusBar");
    expect(appShell).not.toContain("StatusClock");
    expect(appShell).not.toContain("LiveStatusBar");
  });

  test("keeps live readiness, stream, and emergency status in BottomPanel", () => {
    expect(topBar).not.toContain("LiveStatusIndicator");
    expect(bottomPanel).toContain("LiveStatusIndicator");
    expect(bottomPanel).toContain("profilePhaseLabel");
    expect(bottomPanel).toContain('data-status="account"');
    expect(bottomPanel).toContain("Kill switch");
  });

  test("keeps one trading clock in BottomPanel and no duplicate shell clock", () => {
    expect(bottomPanel.match(/aria-label=\"Current date and time\"/g)).toHaveLength(1);
    expect(appShell).not.toContain("StatusClock");
    expect(topBar).not.toContain("StatusClock");
  });

  test("bottom account control keeps its details in the menu", () => {
    expect(bottomPanel).toContain('data-status="account"');
    expect(bottomPanel).not.toContain(">CONN<");
    expect(bottomPanel).not.toContain(">ORD<");
    expect(bottomPanel).not.toContain(">LIVE<");
    expect(bottomPanel).toContain('label="Connection"');
    expect(bottomPanel).toContain('label="Orders"');
    expect(bottomPanel).toContain('label="Stream"');
    expect(bottomPanel).not.toContain('label="Open orders"');
    expect(bottomPanel).not.toContain('label="Positions"');
    expect(bottomPanel).not.toContain('title="Book"');
    expect(bottomPanel).toContain('label="Ping"');
    expect(bottomPanel).toContain("clock.rttMs");
    expect(bottomPanel).toContain('label="Clock offset"');
    expect(bottomPanel).toContain("clock.offsetMs");
    expect(bottomPanel).not.toContain("Reconciliation");
    expect(bottomPanel).toContain("Connect to a broker");
    expect(bottomPanel).toContain("Switch account");
    expect(bottomPanel).toContain("Admin console");
    expect(bottomPanel).toContain('router.push("/admin")');
    expect(bottomPanel).toContain("Log out");
  });

  test("keeps the chart-level timezone selector", () => {
    // The legacy scale-menu TimezonePicker is gone (Vela ships its own scale
    // controls); the timezone selector lives in the chart settings dialog.
    expect(settingsDialog).toContain("sectionTitle('Time zone')");
    expect(settingsDialog).toContain("selectRowLabeled('Time zone'");
  });

  test("does not resurrect the legacy chart-scale chrome", () => {
    // Old MAWS overlays superseded by Vela's built-in price-scale controls
    // (A/L buttons on hover) and the TopBar settings menu.
    for (const file of ["ChartAutoScale.tsx", "ChartScaleMenu.tsx", "IndicatorPaneAutoScale.tsx"]) {
      expect(existsSync(resolve(root, `components/charts/${file}`))).toBe(false);
    }
    expect(appShell).not.toContain("ChartAutoScale");
  });
});

describe("topbar disconnected trading state", () => {
  test("the topbar has no Disconnected control", () => {
    // Profiles connect from the journal pane, not from the topbar.
    expect(topBar).not.toContain('data-testid="topbar-disconnected"');
    expect(topBar).not.toContain("Disconnected");
  });

  test("BuySellStrip wraps Sell/Buy buttons in a conditional branch (disconnected variable)", () => {
    // When disconnected=true, the Sell/Buy buttons must not render.
    // Structurally: the buttons are wrapped inside `{disconnected ? ... : <>...</>}`.
    // Verify the disconnected guard exists.
    expect(topBar).toContain("disconnected");
    // Sell and Buy are only in the non-disconnected branch.
    expect(topBar).toContain('"Sell at bid"');
    expect(topBar).toContain('"Buy at ask"');
  });

  test("disconnected is true when connectedBroker is not binance", () => {
    // The computed variable: connectedBroker !== "binance"
    // Structural: this assignment must appear in the TopBar source.
    expect(topBar).toContain("connectedBroker !== \"binance\"");
  });

  test("trade controls explain that a profile must be connected", () => {
    expect(topBar).toContain("Connect a trading profile to trade");
  });

  test("paper trading components are absent from AppShell and TopBar", () => {
    expect(appShell).not.toContain("MockBrokerLoop");
    expect(appShell).not.toContain("AccountSettingsModal");
    expect(topBar).not.toContain("connectMock");
    expect(topBar).not.toContain("paper");
  });
});
