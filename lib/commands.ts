/**
 * The MAWS command registry — the ONE list of keyboard-triggered actions.
 *
 * Every entry is metadata (id, label, category, default chord) plus the action
 * itself. The shell matcher iterates this list, the shortcuts settings panel
 * renders it, and the command palette (later) will search it: adding an action
 * in one place makes it bindable, configurable and discoverable everywhere.
 *
 * `run` receives a context instead of reaching for singletons, so the registry
 * stays testable and the runtime pieces (store, chart handles, notifications,
 * router, order submission) are wired once by the shell.
 *
 * `defaultShortcut: null` means "palette-only": the action exists and can be
 * recorded in Settings, but ships without a chord so it can never collide with
 * another command or with the chart engine's reserved keys.
 */

import { MAWS_JOURNAL_URL } from "@/lib/maws/journal";
import type { ChartHandle, LastCrosshair, WorkspaceHandle } from "@/lib/chart-registry";
import type { Store } from "@/lib/store";
import type { UiOrderInput } from "@/lib/trading/ui-orders";
import type { SymbolTradingSettings, Timeframe } from "@/types";
import { TIMEFRAMES } from "@/lib/timeframes";
import {
  eventMatchesShortcut,
  isEditableEventTarget,
  type ShortcutChord,
} from "@/lib/shortcuts";

export type CommandCategory =
  | "Navigation"
  | "Workspaces"
  | "Chart"
  | "Timeframe"
  | "Drawings"
  | "Alerts"
  | "Panels"
  | "Layout"
  | "Trading";

/** Fixed category order for the settings panel and the future palette. */
export const COMMAND_CATEGORIES: readonly CommandCategory[] = [
  "Navigation",
  "Workspaces",
  "Chart",
  "Timeframe",
  "Drawings",
  "Alerts",
  "Panels",
  "Layout",
  "Trading",
];

export type CommandId =
  | "nav.symbolSearch"
  | "nav.journal"
  | "settings.shortcuts"
  | "workspace.1"
  | "workspace.2"
  | "workspace.3"
  | "workspace.4"
  | "workspace.5"
  | "workspace.6"
  | "workspace.7"
  | "workspace.8"
  | "workspace.9"
  | "workspace.prev"
  | "workspace.next"
  | "chart.fit"
  | "chart.indicators"
  | "chart.settings"
  | "chart.zoomIn"
  | "chart.zoomOut"
  | "chart.toggleLog"
  | "chart.toggleInvert"
  | "timeframe.1m"
  | "timeframe.3m"
  | "timeframe.5m"
  | "timeframe.15m"
  | "timeframe.30m"
  | "timeframe.1h"
  | "timeframe.2h"
  | "timeframe.4h"
  | "timeframe.1D"
  | "timeframe.1W"
  | "timeframe.1M"
  | "draw.cursor"
  | "draw.magnet"
  | "draw.horizontalRay"
  | "draw.pastePriceRay"
  | "draw.trend"
  | "draw.channel"
  | "draw.fib"
  | "draw.path"
  | "draw.curve"
  | "draw.rect"
  | "draw.circle"
  | "draw.arrowUp"
  | "draw.arrowDown"
  | "draw.text"
  | "draw.delete"
  | "alerts.add"
  | "alerts.panel"
  | "panels.toggleRight"
  | "panels.toggleBottom"
  | "panels.positions"
  | "panels.orders"
  | "panels.tape"
  | "panels.depth"
  | "layout.reset"
  | "trade.buyLimit"
  | "trade.sellStop"
  | "trade.buyMarket"
  | "trade.sellMarket"
  | "trade.cancelOrders"
  | "trade.closePosition"
  | "trade.flatten";

export type CommandShortcutMap = Record<CommandId, ShortcutChord | null>;

/** Everything a command may touch — supplied by the shell (or a test). */
export type CommandContext = {
  get: () => Store;
  chart: (paneId: string) => ChartHandle | undefined;
  workspace: () => WorkspaceHandle | null;
  crosshair: () => LastCrosshair | null;
  workspaces: () => { activeId: string; ids: string[] };
  switchWorkspace: (id: string) => void;
  navigate: (path: string) => void;
  notify: (tone: "info" | "success" | "error", text: string) => void;
  confirm: (message: string) => boolean;
  submitOrder: (input: UiOrderInput) => void;
  newClientOrderId: () => string;
  orderQty: (symbol: string, price: number) => number;
  marginLabel: (symbol: string) => string;
  tradingFor: (symbol: string) => SymbolTradingSettings;
  /** Last traded price from the feed, or null before the first tick. */
  lastPrice: (symbol: string) => number | null;
  /** Live open orders (id + symbol only — commands never mutate broker state). */
  orders: () => Array<{ id: string; symbol: string }>;
  /** Live open positions (id + symbol + side + size). */
  positions: () => Array<{
    id: string;
    symbol: string;
    side: "long" | "short";
    qty: number;
  }>;
  /** Guarded broker dispatch: cancel one order. */
  cancelOrder: (id: string) => void;
  /** Guarded broker dispatch: close one symbol's position at market. */
  closePosition: (idOrSymbol: string) => void;
  /** Panic flatten: close every position at market, then cancel all stops. */
  flattenAll: () => Promise<void>;
};

export type CommandDef = {
  id: CommandId;
  label: string;
  category: CommandCategory;
  /** `null` = unbound by default (palette-only until the user records a chord). */
  defaultShortcut: ShortcutChord | null;
  run: (ctx: CommandContext) => void;
};

const NO_CROSSHAIR =
  "No crosshair price — hover the chart to pick a price first.";
const NO_PANE = "No chart pane is open.";

function activePane(state: Store) {
  return state.panes.find((pane) => pane.id === state.activePaneId) ?? state.panes[0];
}

/** The price the pointer/menu/clipboard points at, in the shell's own order. */
function targetPrice(ctx: CommandContext, state: Store): number | null {
  return ctx.crosshair()?.price ?? state.contextMenu?.price ?? state.clipboardPrice ?? null;
}

function drawingId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** The chart's own order confirmation rule, shared by every order-placing command. */
function shouldConfirmOrder(ctx: CommandContext, state: Store, symbol: string): boolean {
  return ctx.tradingFor(symbol).confirmOrders && !state.chartSettings.oneClickTrading;
}

/**
 * The shared hotkey order path: same confirmation rule as the top-bar buttons
 * (`confirmOrders` unless one-click trading is on), same dispatch boundary, so
 * the risk gates and reconciliation see every hotkey order.
 */
function placeHotkeyOrder(
  ctx: CommandContext,
  side: "buy" | "sell",
  type: "limit" | "stop",
): void {
  const state = ctx.get();
  const pane = activePane(state);
  if (!pane) {
    ctx.notify("info", NO_PANE);
    return;
  }
  const price = targetPrice(ctx, state);
  if (price == null) {
    ctx.notify("info", NO_CROSSHAIR);
    return;
  }
  const qty = ctx.orderQty(pane.symbol, price);
  if (!(qty > 0)) {
    ctx.notify("info", `No order size configured for ${pane.symbol}.`);
    return;
  }
  if (shouldConfirmOrder(ctx, state, pane.symbol)) {
    const label = side === "buy" ? "Buy" : "Sell";
    const kind = type === "limit" ? "Limit" : "Stop";
    const ok = ctx.confirm(
      `${label} ${pane.symbol} · ${kind.toLowerCase()} @ ${price} · margin ${ctx.marginLabel(pane.symbol)}?`,
    );
    if (!ok) return;
  }
  ctx.submitOrder({
    symbol: pane.symbol,
    side,
    type,
    price,
    qty,
    clientOrderId: ctx.newClientOrderId(),
  });
}

/** Market order through the same TopBar rule → dispatch boundary as the buttons. */
function placeMarketOrder(ctx: CommandContext, side: "buy" | "sell"): void {
  const state = ctx.get();
  const pane = activePane(state);
  if (!pane) {
    ctx.notify("info", NO_PANE);
    return;
  }
  const price = ctx.lastPrice(pane.symbol) ?? targetPrice(ctx, state);
  if (price == null || !(price > 0)) {
    ctx.notify("info", `No price for ${pane.symbol} yet — wait for the feed to quote it.`);
    return;
  }
  const qty = ctx.orderQty(pane.symbol, price);
  if (!(qty > 0)) {
    ctx.notify("info", `No order size configured for ${pane.symbol}.`);
    return;
  }
  const trading = ctx.tradingFor(pane.symbol);
  const type = trading.defaultOrderType === "limit" ? "limit" : "market";
  if (shouldConfirmOrder(ctx, state, pane.symbol)) {
    const ok = ctx.confirm(
      `${side === "buy" ? "Buy" : "Sell"} ${pane.symbol} · margin ${ctx.marginLabel(pane.symbol)} @ ${
        type === "limit" ? price : "market"
      }?`,
    );
    if (!ok) return;
  }
  ctx.submitOrder({
    symbol: pane.symbol,
    side,
    type,
    price,
    qty,
    clientOrderId: ctx.newClientOrderId(),
  });
}

/** Cancel the active symbol's open orders through the guarded dispatch layer. */
function cancelSymbolOrders(ctx: CommandContext): void {
  const state = ctx.get();
  const pane = activePane(state);
  if (!pane) {
    ctx.notify("info", NO_PANE);
    return;
  }
  const open = ctx.orders().filter((order) => order.symbol === pane.symbol);
  if (open.length === 0) {
    ctx.notify("info", `No open orders on ${pane.symbol}.`);
    return;
  }
  if (shouldConfirmOrder(ctx, state, pane.symbol)) {
    const ok = ctx.confirm(
      `Cancel ${open.length} open order${open.length === 1 ? "" : "s"} on ${pane.symbol}?`,
    );
    if (!ok) return;
  }
  for (const order of open) ctx.cancelOrder(order.id);
}

/** Close the active symbol's position. ALWAYS asks, even with one-click on. */
function closeActivePosition(ctx: CommandContext): void {
  const state = ctx.get();
  const pane = activePane(state);
  if (!pane) {
    ctx.notify("info", NO_PANE);
    return;
  }
  const position = ctx
    .positions()
    .find((candidate) => candidate.symbol === pane.symbol && candidate.qty > 0);
  if (!position) {
    ctx.notify("info", `No open ${pane.symbol} position.`);
    return;
  }
  const ok = ctx.confirm(
    `Close the ${position.side} ${position.symbol} position at market?`,
  );
  if (!ok) return;
  ctx.closePosition(position.symbol);
}

/** Close every open position. ALWAYS asks, even with one-click on. */
function flattenAllPositions(ctx: CommandContext): void {
  const open = ctx.positions().filter((position) => position.qty > 0);
  if (open.length === 0) {
    ctx.notify("info", "No open positions to flatten.");
    return;
  }
  const symbols = [...new Set(open.map((position) => position.symbol))];
  const ok = ctx.confirm(
    `Flatten ${open.length} open position${open.length === 1 ? "" : "s"} (${symbols.join(", ")}) at market?`,
  );
  if (!ok) return;
  void ctx.flattenAll();
}

function switchRelative(ctx: CommandContext, delta: 1 | -1): void {
  const { activeId, ids } = ctx.workspaces();
  if (ids.length < 2) return;
  const index = ids.indexOf(activeId);
  if (index < 0) return;
  const next = ids[(index + delta + ids.length) % ids.length];
  if (next && next !== activeId) ctx.switchWorkspace(next);
}

function toggleLogScale(ctx: CommandContext): void {
  const state = ctx.get();
  const settings = state.chartSettings;
  const logarithmic =
    settings.logScale || settings.priceScaleMode === "logarithmic";
  state.patchChartSettings(
    logarithmic
      ? { logScale: false, priceScaleMode: "normal" }
      : { logScale: true },
  );
}

function deleteSelectedDrawing(ctx: CommandContext): void {
  const state = ctx.get();
  const pane = activePane(state);
  const id = state.selectedDrawingId;
  if (!pane || !id) {
    ctx.notify("info", "No drawing selected — click one on the chart first.");
    return;
  }
  state.removeDrawing(pane.id, id);
}

/** Workspace slots 1–9: fixed defaults, still rebindable like every command. */
const WORKSPACE_COMMANDS: CommandDef[] = Array.from({ length: 9 }, (_, index) => ({
  id: `workspace.${index + 1}` as CommandId,
  label: `Switch to workspace ${index + 1}`,
  category: "Workspaces" as const,
  defaultShortcut: { key: String(index + 1), alt: true },
  run: (ctx: CommandContext) => {
    const id = ctx.workspaces().ids[index];
    if (id) ctx.switchWorkspace(id);
  },
}));

/** Every timeframe as its own palette-ready action (no default chords). */
const TIMEFRAME_COMMANDS: CommandDef[] = TIMEFRAMES.map((timeframe) => ({
  id: `timeframe.${timeframe.id}` as CommandId,
  label: `Timeframe ${timeframe.label}`,
  category: "Timeframe" as const,
  defaultShortcut: null,
  run: (ctx: CommandContext) => {
    const state = ctx.get();
    if (!activePane(state)) {
      ctx.notify("info", NO_PANE);
      return;
    }
    state.setTimeframe(timeframe.id as Timeframe);
  },
}));

/** Drawing tools that arm the active chart; all ship unbound. */
const DRAWING_TOOL_COMMANDS: CommandDef[] = (
  [
    ["trend", "Trend line tool"],
    ["channel", "Parallel channel tool"],
    ["fib", "Fib retracement tool"],
    ["path", "Polyline tool"],
    ["dcurve", "Curve tool"],
    ["rect", "Rectangle tool"],
    ["circle", "Ellipse tool"],
    ["arrowUp", "Arrow up tool"],
    ["arrowDown", "Arrow down tool"],
    ["text", "Text tool"],
  ] as const
).map(([tool, label]) => ({
  id: `draw.${tool}` as CommandId,
  label,
  category: "Drawings" as const,
  defaultShortcut: null,
  run: (ctx: CommandContext) => {
    ctx.get().setDrawingTool(tool);
  },
}));

export const COMMANDS: readonly CommandDef[] = [
  {
    id: "nav.symbolSearch",
    label: "Symbol search",
    category: "Navigation",
    defaultShortcut: { key: "k", ctrl: true },
    run: (ctx) => {
      ctx.workspace()?.openSymbolSearch();
    },
  },
  {
    id: "nav.journal",
    label: "Open trading journal",
    category: "Navigation",
    defaultShortcut: { key: "z", alt: true },
    run: (ctx) => ctx.navigate(MAWS_JOURNAL_URL),
  },
  {
    id: "settings.shortcuts",
    label: "Open command center",
    category: "Navigation",
    defaultShortcut: { key: "k", ctrl: true, alt: true },
    run: (ctx) => ctx.get().setSettingsOpen(true),
  },
  ...WORKSPACE_COMMANDS,
  {
    id: "workspace.prev",
    label: "Previous workspace",
    category: "Workspaces",
    defaultShortcut: { key: "arrowleft", alt: true },
    run: (ctx) => switchRelative(ctx, -1),
  },
  {
    id: "workspace.next",
    label: "Next workspace",
    category: "Workspaces",
    defaultShortcut: { key: "arrowright", alt: true },
    run: (ctx) => switchRelative(ctx, 1),
  },
  {
    id: "chart.fit",
    label: "Fit chart / reset scale",
    category: "Chart",
    defaultShortcut: { key: "r", alt: true },
    run: (ctx) => {
      const state = ctx.get();
      const pane = activePane(state);
      if (!pane) return;
      const chart = ctx.chart(pane.id);
      chart?.vela.setVisibleRangePreset("ALL");
      try {
        chart?.vela.renderer.set("autoScale", true);
      } catch {
        /* A chart that is still mounting has no renderer yet. */
      }
      state.setRange("All");
    },
  },
  {
    id: "chart.indicators",
    label: "Open indicator picker",
    category: "Chart",
    defaultShortcut: { key: "/" },
    run: (ctx) => {
      ctx.workspace()?.openIndicators();
    },
  },
  {
    id: "chart.settings",
    label: "Settings",
    category: "Chart",
    defaultShortcut: { key: ",", ctrl: true },
    run: (ctx) => {
      const state = ctx.get();
      (
        ctx.chart(state.activePaneId)?.renderer as unknown as {
          openSettings?: (section?: string) => void;
        }
      )?.openSettings?.();
    },
  },
  {
    id: "chart.zoomIn",
    label: "Zoom chart in",
    category: "Chart",
    defaultShortcut: { key: "arrowup", alt: true },
    run: (ctx) => {
      const workspace = ctx.workspace();
      if (!workspace) {
        ctx.notify("info", "Zoom needs a mounted chart.");
        return;
      }
      workspace.zoom("in");
    },
  },
  {
    id: "chart.zoomOut",
    label: "Zoom chart out",
    category: "Chart",
    defaultShortcut: { key: "arrowdown", alt: true },
    run: (ctx) => {
      const workspace = ctx.workspace();
      if (!workspace) {
        ctx.notify("info", "Zoom needs a mounted chart.");
        return;
      }
      workspace.zoom("out");
    },
  },
  {
    id: "chart.toggleLog",
    label: "Toggle logarithmic scale",
    category: "Chart",
    defaultShortcut: null,
    run: toggleLogScale,
  },
  {
    id: "chart.toggleInvert",
    label: "Toggle inverted price scale",
    category: "Chart",
    defaultShortcut: { key: "i", alt: true },
    run: (ctx) => {
      const state = ctx.get();
      state.patchChartSettings({ invertScale: !state.chartSettings.invertScale });
    },
  },
  ...TIMEFRAME_COMMANDS,
  {
    id: "draw.cursor",
    label: "Select cursor tool",
    category: "Drawings",
    defaultShortcut: { key: "escape" },
    run: (ctx) => ctx.get().setDrawingTool("cursor"),
  },
  {
    id: "draw.magnet",
    label: "Toggle magnet",
    category: "Drawings",
    defaultShortcut: { key: "m", alt: true },
    run: (ctx) => {
      const state = ctx.get();
      state.setMagnet(!state.magnet);
    },
  },
  {
    id: "draw.horizontalRay",
    label: "Horizontal ray at crosshair",
    category: "Drawings",
    defaultShortcut: { key: "h", alt: true },
    run: (ctx) => {
      const state = ctx.get();
      const pane = activePane(state);
      if (!pane) return;
      const price = targetPrice(ctx, state);
      if (price == null) {
        ctx.notify("info", NO_CROSSHAIR);
        return;
      }
      const from = ctx.chart(pane.id)?.vela.getVisibleRange()?.from;
      const time =
        typeof from === "number"
          ? Math.floor(from / 1000)
          : (ctx.crosshair()?.time ?? Math.floor(Date.now() / 1000));
      state.addDrawing(pane.id, {
        id: drawingId(),
        tool: "hray",
        points: [{ time, price }],
        color: "var(--app-muted)",
      });
    },
  },
  {
    id: "draw.pastePriceRay",
    label: "Paste copied price as horizontal ray",
    category: "Drawings",
    defaultShortcut: { key: "v", ctrl: true },
    run: (ctx) => {
      const state = ctx.get();
      const pane = activePane(state);
      if (!pane) return;
      const price = state.clipboardPrice;
      if (price == null) {
        ctx.notify("info", "No copied price — copy a price from the tape or the chart first.");
        return;
      }
      state.addDrawing(pane.id, {
        id: drawingId(),
        tool: "hray",
        points: [{ time: Math.floor(Date.now() / 1000), price }],
        color: "var(--app-accent)",
      });
    },
  },
  ...DRAWING_TOOL_COMMANDS,
  {
    id: "draw.delete",
    label: "Delete selected drawing",
    category: "Drawings",
    defaultShortcut: null,
    run: deleteSelectedDrawing,
  },
  {
    id: "alerts.add",
    label: "Add alert at crosshair",
    category: "Alerts",
    defaultShortcut: { key: "a", alt: true },
    run: (ctx) => {
      const state = ctx.get();
      const pane = activePane(state);
      if (!pane) return;
      const price = targetPrice(ctx, state);
      if (price == null) {
        ctx.notify("info", NO_CROSSHAIR);
        return;
      }
      state.addAlert({ symbol: pane.symbol, price, side: "above", enabled: true });
      state.setRightDock("alerts");
    },
  },
  {
    id: "alerts.panel",
    label: "Open alerts panel",
    category: "Alerts",
    defaultShortcut: { key: "a", alt: true, shift: true },
    run: (ctx) => ctx.get().setRightDock("alerts"),
  },
  {
    id: "panels.toggleRight",
    label: "Toggle right panel",
    category: "Panels",
    defaultShortcut: { key: "r", alt: true, shift: true },
    run: (ctx) => {
      const state = ctx.get();
      if (state.rightOpen && state.rightPanelOpen) state.setRightPanelOpen(false);
      else state.setRightDock(state.rightDock);
    },
  },
  {
    id: "panels.toggleBottom",
    label: "Toggle bottom panel",
    category: "Panels",
    defaultShortcut: { key: "b", alt: true },
    run: (ctx) => {
      const state = ctx.get();
      state.setBottomOpen(!state.bottomOpen);
    },
  },
  {
    id: "panels.positions",
    label: "Open positions panel",
    category: "Panels",
    defaultShortcut: null,
    run: (ctx) => ctx.get().setBottomTab("positions"),
  },
  {
    id: "panels.orders",
    label: "Open orders panel",
    category: "Panels",
    defaultShortcut: null,
    run: (ctx) => ctx.get().setBottomTab("orders"),
  },
  {
    id: "panels.tape",
    label: "Open tape panel",
    category: "Panels",
    defaultShortcut: null,
    run: (ctx) => ctx.get().setRightDock("tape"),
  },
  {
    id: "panels.depth",
    label: "Open DOM / depth panel",
    category: "Panels",
    defaultShortcut: null,
    run: (ctx) => ctx.get().setRightDock("depth"),
  },
  {
    id: "layout.reset",
    label: "Reset chart layout",
    category: "Layout",
    defaultShortcut: { key: "0", alt: true },
    run: (ctx) => {
      const state = ctx.get();
      state.setMaximizedPane(null);
      state.setLayout(1);
      if (state.orientation !== "h") state.toggleOrientation();
    },
  },
  {
    id: "trade.buyLimit",
    label: "Buy limit at crosshair",
    category: "Trading",
    defaultShortcut: { key: "t", shift: true },
    run: (ctx) => placeHotkeyOrder(ctx, "buy", "limit"),
  },
  {
    id: "trade.sellStop",
    label: "Sell stop at crosshair",
    category: "Trading",
    defaultShortcut: { key: "s", alt: true, shift: true },
    run: (ctx) => placeHotkeyOrder(ctx, "sell", "stop"),
  },
  {
    id: "trade.buyMarket",
    label: "Buy at market",
    category: "Trading",
    defaultShortcut: null,
    run: (ctx) => placeMarketOrder(ctx, "buy"),
  },
  {
    id: "trade.sellMarket",
    label: "Sell at market",
    category: "Trading",
    defaultShortcut: null,
    run: (ctx) => placeMarketOrder(ctx, "sell"),
  },
  {
    id: "trade.cancelOrders",
    label: "Cancel open orders on this symbol",
    category: "Trading",
    defaultShortcut: null,
    run: cancelSymbolOrders,
  },
  {
    id: "trade.closePosition",
    label: "Close position on this symbol",
    category: "Trading",
    defaultShortcut: null,
    run: closeActivePosition,
  },
  {
    id: "trade.flatten",
    label: "Flatten all positions (panic)",
    category: "Trading",
    defaultShortcut: { key: "f", ctrl: true, alt: true, shift: true },
    run: flattenAllPositions,
  },
];

/**
 * The one matcher: a keystroke that is being TYPED (or is mid-composition) never
 * resolves to a command, so no single-key shortcut can fire inside a field.
 * Returns null for "no command", including the "user is typing" case.
 */
export function matchCommand(
  event: KeyboardEvent,
  shortcuts: CommandShortcutMap,
): CommandDef | null {
  if (isEditableEventTarget(event) || event.isComposing) return null;
  for (const command of COMMANDS) {
    if (eventMatchesShortcut(event, shortcuts[command.id])) return command;
  }
  return null;
}

export function commandById(id: CommandId): CommandDef {
  const found = COMMANDS.find((command) => command.id === id);
  if (!found) throw new Error(`Unknown command: ${id}`);
  return found;
}
