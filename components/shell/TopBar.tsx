"use client";

import { ToolbarBtn } from "@/components/ui/ToolbarBtn";
import { getChart, getWorkspace } from "@/lib/chart-registry";
import type { ThemeName } from "@/lib/charting";
import { CHART_STYLES } from "@/lib/chart-style";
import { VelaDrawingBar } from "@/components/drawings/VelaDrawingBar";
import { MawsProductMenu } from "@/components/shell/MawsProductMenu";
import { WorkspaceSwitcher } from "@/components/shell/WorkspaceSwitcher";
import { formatPrice, mawsFeed } from "@/lib/maws/feed";
import { formatTicker } from "@/lib/maws/universe";
import { useActivePane, useAppStore } from "@/lib/store";
import { useLiveStore } from "@/lib/live/store";
import { TIMEFRAMES } from "@/lib/timeframes";
import { newClientOrderId, submitOrderFromUi } from "@/lib/trading/ui-orders";
import { liveApi } from "@/lib/live/api";
import { useCanTrade } from "@/lib/trading/can-trade";
import {
  formatMarginLabel,
  bumpTopbarMargin,
  quantizeQtyToStep,
  qtyStepFor,
  resolveOrderQty,
  resolveSymbolTrading,
  topbarSeedMargin,
} from "@/lib/trading/symbol-settings";
import { useQuote } from "@/lib/use-quotes";
import {
  applyVelaThemeEverywhere,
  velaThemeNameFromAppSettings,
} from "@/lib/app-theme";
import { applyThemeToCharts } from "@/lib/vela-chart-settings";
import type { Timeframe } from "@/types";
import { VelaTemplateMenu } from "@/components/shell/VelaTemplateMenu";
import { VelaLayoutButton } from "@/components/shell/VelaLayoutButton";
import { useFeedHealth } from "@/components/shell/FeedStatusIndicator";
import {
  Camera,
  ChevronDown,
  ChevronsLeft,
  Diamond,
  Maximize,
  Moon,
  Rewind,
  Settings,
} from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

const BAR_TFS: Timeframe[] = ["1m", "5m", "15m", "30m", "1h", "4h", "1D", "1W", "1M"];
const MORE_TFS: Timeframe[] = ["3m", "2h"];
const TOPBAR_ICON_ORDER_KEY = "maws.topbarIconOrder.v2";
const TOPBAR_ICON_IDS = [
  "screenshot",
  "fullscreen",
  "theme",
  "tradestate",
  "settings",
  "template",
] as const;
type TopbarIconId = (typeof TOPBAR_ICON_IDS)[number];

function isTopbarIconId(value: unknown): value is TopbarIconId {
  return typeof value === "string" && TOPBAR_ICON_IDS.some((id) => id === value);
}

function loadTopbarIconOrder(): TopbarIconId[] {
  try {
    const raw = localStorage.getItem(TOPBAR_ICON_ORDER_KEY);
    const saved: unknown = raw ? JSON.parse(raw) : null;
    // The journal and the console moved to the right rail; their old top-bar
    // slots are dropped. The journal's becomes Settings, as before.
    const migrated = Array.isArray(saved) ? saved.map((v) => (v === "journal" ? "settings" : v)) : [];
    const order = migrated.filter(isTopbarIconId);
    const merged = [
      ...new Set(order),
      ...TOPBAR_ICON_IDS.filter((id) => !order.includes(id)),
    ];
    if (!order.includes("fullscreen")) {
      merged.splice(merged.indexOf("fullscreen"), 1);
      merged.splice(merged.indexOf("screenshot") + 1, 0, "fullscreen");
    }
    return merged;
  } catch {
    return [...TOPBAR_ICON_IDS];
  }
}




function CandleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M5 3v10M11 2v12" stroke="currentColor" strokeWidth="1.2" />
      <rect x="3.2" y="5" width="3.6" height="6" fill="currentColor" />
      <rect x="9.2" y="4" width="3.6" height="7" fill="currentColor" />
    </svg>
  );
}

function ChartStyleIcon({
  id,
  className = "",
}: {
  id: (typeof CHART_STYLES)[number]["id"];
  className?: string;
}) {
  const common = `shrink-0 ${className}`;
  switch (id) {
    case "solid":
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" className={common} fill="none">
          <path d="M5 2.5v13M13 1.5v15" stroke="currentColor" strokeWidth="1.2" />
          <rect x="3.2" y="5" width="3.6" height="7" fill="currentColor" />
          <rect x="11.2" y="4" width="3.6" height="8" fill="currentColor" />
        </svg>
      );
    case "hollow":
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" className={common} fill="none">
          <path d="M5 2.5v13M13 1.5v15" stroke="currentColor" strokeWidth="1.2" />
          <rect x="3.2" y="5" width="3.6" height="7" stroke="currentColor" strokeWidth="1.3" />
          <rect x="11.2" y="4" width="3.6" height="8" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      );
    case "heikinashi":
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" className={common} fill="none">
          <path d="M4.5 3v12M9 2v14M13.5 4v10" stroke="currentColor" strokeWidth="1.1" />
          <rect x="2.8" y="6" width="3.4" height="5.5" fill="currentColor" />
          <rect x="7.3" y="5" width="3.4" height="7" fill="currentColor" opacity="0.55" />
          <rect x="11.8" y="7" width="3.4" height="4.5" fill="currentColor" />
        </svg>
      );
    case "bars":
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" className={common} fill="none">
          <path
            d="M4 3.5v11M2.5 7H4M4 12h1.5M9 2.5v13M7.5 6H9M9 11h1.5M14 3v12M12.5 8H14M14 11.5h1.5"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="square"
          />
        </svg>
      );
    case "line":
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" className={common} fill="none">
          <path
            d="M2 12.5 6 7.5 9.5 10.5 16 4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </svg>
      );
    case "area":
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" className={common} fill="none">
          <path
            d="M2 13.5 6 8 9.5 11 16 4.5V15H2v-1.5Z"
            fill="currentColor"
            opacity="0.28"
          />
          <path
            d="M2 13.5 6 8 9.5 11 16 4.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </svg>
      );
    case "baseline":
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" className={common} fill="none">
          <path d="M2 9.5h14" stroke="currentColor" strokeWidth="1" strokeDasharray="2 2" opacity="0.7" />
          <path
            d="M2 12 5.5 7.5 9 10.5 16 5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path d="M2 12 5.5 7.5 9 10.5 16 5V15H2v-3Z" fill="currentColor" opacity="0.22" />
        </svg>
      );
    default:
      return <CandleIcon />;
  }
}

function IndicatorsIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <path d="M2 12h3V5H2v7zm4.5 0h3V3h-3v9zM11 12h3V6h-3v6z" fill="currentColor" />
    </svg>
  );
}

/** Stepped topbar sizing: min 10 USDT margin, 10 USDT steps; qty is derived
 *  from margin × leverage at the order price. */
function marginToQty(symbol: string, margin: number, price: number): number {
  if (!(price > 0)) return 0;
  const t = resolveSymbolTrading(symbol);
  const lev = Math.max(1, t.leverage);
  return quantizeQtyToStep((margin * lev) / price, qtyStepFor(symbol));
}

/** Isolated so quote ticks don't re-render the whole top bar. */
function BuySellStrip({
  symbol,
  onSell,
  onBuy,
  onContextMenu,
}: {
  symbol: string;
  onSell: (price: number, qty: number) => void;
  onBuy: (price: number, qty: number) => void;
  onContextMenu: (x: number, y: number) => void;
}) {
  const quote = useQuote(symbol);
  const connectedBroker = useAppStore((s) => s.connectedBroker);
  const livePhase = useLiveStore((s) => s.phase);
  const liveProfileId = useLiveStore((s) => s.profileId);
  const liveReady = useLiveStore((s) => s.ready);
  const orderSubmitting = useLiveStore((s) => s.orderSubmitting);
  const riskCaps = useLiveStore((s) => s.riskCaps);
  const gate = useCanTrade();
  const syncBlocked = gate.fast && !gate.canTrade;
  const timeframe = useAppStore((s) => {
    const pane = s.panes.find((p) => p.id === s.activePaneId);
    return pane?.timeframe ?? "1D";
  });
  const [feedLive, setFeedLive] = useState(
    () => mawsFeed.getKlineStatus(symbol, timeframe) === "live",
  );
  useEffect(() => {
    const id = setInterval(() => {
      setFeedLive(mawsFeed.getKlineStatus(symbol, timeframe) === "live");
    }, 1_000);
    return () => clearInterval(id);
  }, [symbol, timeframe]);

  const bid = quote ? quote.last * 0.9999 : 0;
  const ask = quote ? quote.last * 1.0001 : 0;
  // Topbar sizing is margin-based: min 10 USDT, ±10 steps. Seeded once per
  // symbol from the trading defaults; a hand-set margin is never stomped by
  // quote ticks. Qty is derived at click time from margin × leverage / price.
  const [margin, setMargin] = useState<number | null>(null);
  const [marginSymbol, setMarginSymbol] = useState(symbol);
  const [marginDraft, setMarginDraft] = useState<string | null>(null);
  if (symbol !== marginSymbol) {
    setMarginSymbol(symbol);
    setMargin(null);
    setMarginDraft(null);
  }
  const marginValue = margin ?? topbarSeedMargin(symbol);
  const bumpMargin = (dir: 1 | -1) =>
    setMargin(bumpTopbarMargin(symbol, marginValue, dir));
  const units = marginToQty(symbol, marginValue, bid || ask);
  const plannedNotional = quote ? units * quote.last : 0;
  const capBlocked = riskCaps != null && plannedNotional > riskCaps.maxOrderNotionalUsd;
  const capTitle = capBlocked && riskCaps
    ? `Order notional ${plannedNotional.toFixed(2)} USD exceeds max order notional ${riskCaps.maxOrderNotionalUsd} USD. Lower margin/leverage or edit risk caps in Settings.`
    : undefined;
  const profileBlocked = livePhase === "switching" || livePhase === "degraded" || livePhase === "failed" || livePhase === "detached" || (connectedBroker === "binance" && liveProfileId !== null && (!liveReady || livePhase !== "ready"));
  // When not connected to any broker, treat as a halted state so the buttons
  // are visibly disabled and the title explains why.
  const disconnected = connectedBroker !== "binance";
  const disabled = !quote || !feedLive || profileBlocked || disconnected || orderSubmitting || syncBlocked || capBlocked;
  const feedTitle = capTitle ?? (orderSubmitting
    ? "Order submission in progress"
    : disconnected
      ? "Connect a trading profile to trade"
      : syncBlocked
        ? `Syncing... ${gate.reason ?? "connecting"}`
        : profileBlocked
          ? "Trading halted: profile switch in progress"
          : !feedLive
            ? "Trading halted: market data not live"
            : undefined);
  return (
    <div
      className="ml-1 flex shrink-0 items-center gap-1"
      onContextMenu={(e) => {
        if (!quote) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
    >
      {disconnected ? null : (
        <>
      {/* Connected status dot */}
      <button
        type="button"
        data-testid="panic-flatten-button"
        aria-label="Flatten all positions"
        title="Panic: close ALL positions at market (reduce-only), then cancel all stops. Works even if the chart feed is down."
        className="h-[26px] shrink-0 rounded-[4px] border border-[color-mix(in_srgb,var(--app-down)_60%,transparent)] bg-[color-mix(in_srgb,var(--app-down)_18%,transparent)] px-2 text-[length:var(--app-fs-10)] font-bold uppercase tracking-[0.05em] text-[var(--app-down)] hover:bg-[color-mix(in_srgb,var(--app-down)_30%,transparent)]"
        onClick={() => {
          void liveApi.flattenAll().then((res) => {
            const closed = res.closedPositions?.length ?? 0;
            const failures = res.failures?.length ?? 0;
            useLiveStore.getState().notify(
              failures > 0 ? "error" : "success",
              `Flatten all: closed ${closed} position(s), canceled ${res.canceledOrderIds?.length ?? 0} order(s)${failures > 0 ? `, ${failures} failure(s)` : ""}.`,
            );
          }).catch((error) => {
            useLiveStore.getState().notify("error", error instanceof Error ? error.message : "Flatten all failed.");
          });
        }}
      >
        Flatten all
      </button>
      <span
        className="flex shrink-0 items-center gap-1 px-1 text-[length:var(--app-fs-11)] text-(--app-muted)"
        title={liveProfileId === "binance-production" ? "Connected to Binance Live" : "Connected to Binance Testnet"}
      >
        <span
          className={`size-1.5 shrink-0 rounded-full ${liveProfileId === "binance-production" ? "bg-[#f0b90b]" : "bg-[var(--app-up)]"}`}
        />
      </span>
      <button
        type="button"
        disabled={disabled}
        title={feedTitle}
        aria-label="Sell at bid"
        className="trade-block trade-block-sell flex h-[26px] shrink-0 items-center gap-2 px-2 text-[length:var(--app-fs-12)] tabular-nums disabled:[&>span]:text-(--app-disabled)"
        onClick={() => {
          if (!quote || orderSubmitting) return;
          const qty = marginToQty(symbol, marginValue, bid);
          if (qty > 0) onSell(bid, qty);
        }}
      >
        <span className="size-1.5 shrink-0 rounded-full bg-[var(--app-down)]" />
        {syncBlocked ? (
          <span className="shrink-0 text-[var(--app-down)]">Syncing...</span>
        ) : (
          <>
            <span className="shrink-0 text-[var(--app-down)]">Sell</span>
            <span className="min-w-0 truncate text-(--app-text)">
              {quote ? formatPrice(symbol, bid) : "—"}
            </span>
          </>
        )}
      </button>
      <div
        className="trade-hover flex h-[26px] shrink-0 items-center gap-0 px-0 rounded-[8px]"
        title={`Margin × leverage → order size (min 10)`}
      >
        <button
          type="button"
          aria-label="Decrease margin"
          disabled={disabled || marginValue <= 10}
          className="flex h-6 w-[14px] items-center justify-center text-[length:var(--app-fs-12)] text-(--app-muted) hover:bg-(--app-hover) disabled:[&>span]:text-(--app-disabled)"
          onClick={() => bumpMargin(-1)}
        >
          −
        </button>
        <input
          aria-label="Order margin"
          className="w-8 border-b border-(--app-border) bg-transparent pb-1 text-center text-[length:var(--app-fs-12)] font-medium tabular-nums text-(--app-text) outline-none focus:border-(--app-muted)"
          value={marginDraft ?? marginValue}
          onChange={(e) => {
            setMarginDraft(e.target.value);
            const next = Number(e.target.value);
            if (Number.isFinite(next) && next >= 10) {
              setMargin(Math.round(next / 10) * 10 || 10);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") {
              setMarginDraft(null);
              (e.target as HTMLInputElement).blur();
            }
          }}
          onBlur={() => setMarginDraft(null)}
        />
        <button
          type="button"
          aria-label="Increase margin"
          disabled={disabled}
          className="flex h-6 w-[14px] items-center justify-center text-[length:var(--app-fs-12)] text-(--app-muted) hover:bg-(--app-hover) disabled:text-(--app-disabled)"
          onClick={() => bumpMargin(1)}
        >
          +
        </button>
      </div>
      <button
        type="button"
        disabled={disabled}
        title={feedTitle}
        aria-label="Buy at ask"
        className="trade-block trade-block-buy flex h-[26px] shrink-0 items-center gap-2 px-2 text-[length:var(--app-fs-12)] tabular-nums disabled:opacity-40"
        onClick={() => {
          if (!quote || orderSubmitting) return;
          const qty = marginToQty(symbol, marginValue, ask);
          if (qty > 0) onBuy(ask, qty);
        }}
      >
        {syncBlocked ? (
          <span className="shrink-0 text-[var(--app-up)]">Syncing...</span>
        ) : (
          <>
            <span className="min-w-0 truncate text-(--app-text)">
              {quote ? formatPrice(symbol, ask) : "—"}
            </span>
            <span className="shrink-0 text-[var(--app-up)]">Buy</span>
            <span className="size-1.5 shrink-0 rounded-full bg-[var(--app-up)]" />
          </>
        )}
      </button>
        </>
      )}

    </div>
  );
}

/** Switch order, and where the crescent points at each stop: the stops walk the
 *  compass clockwise, one equal step per click (a fifth of a turn). */
const THEME_CYCLE = ["black", "dark", "classic", "light", "gruvbox"] as const;
/** One stop's bearing. Five themes ⇒ 72° per click, five clicks per full turn. */
const THEME_STEP_DEG = 360 / THEME_CYCLE.length;
const THEME_LABEL: Record<string, string> = {
  black: "True Black",
  dark: "Muted",
  classic: "Classic",
  light: "White",
  gruvbox: "Gruvbox",
};
/**
 * Cumulative steps already made this session. Module-level on purpose:
 * the angle must only ever increase, so a CSS clockwise sweep survives every
 * hop including Gruvbox → Black (288° → 360°), and it must not reset when the
 * bar re-mounts (dev fast-refresh, panel churn).
 */
let themeTurns = 0;
/** The theme the last click (or re-anchor) settled on — tells our own switches
 *  apart from a theme chosen elsewhere, which must re-point the crescent. */
let themeTurnedTo = "";

/**
 * The topbar theme switch's icon.
 *
 * ONE crescent marks the five stops (True Black, Muted, Classic, White, Gruvbox).
 * The host feeds it a *cumulative* angle that grows by one equal step (72°) per
 * click, so every switch — and the wrap back to Black — sweeps clockwise; a
 * per-theme angle would rewind the long way on the last hop.
 */
function ThemeIcon({ rotation }: { rotation: number }) {
  return (
    <Moon
      aria-hidden="true"
      size={15}
      style={{
        transform: `rotate(${rotation}deg)`,
        // One equal step: most of the arc in the first frames, a short settle.
        transition: "transform 190ms cubic-bezier(0.2, 0.9, 0.2, 1)",
      }}
    />
  );
}

export function TopBar() {
  const pane = useActivePane();
  const feedHealth = useFeedHealth();
  const setTimeframe = useAppStore((s) => s.setTimeframe);
  const indicatorMenuOpen = useAppStore((s) => s.indicatorMenuOpen);
  const setIndicatorMenuOpen = useAppStore((s) => s.setIndicatorMenuOpen);
  const closeMenus = useAppStore((s) => s.closeMenus);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  // The arrow folds the ENTIRE right side — panel body AND the shortcut rail.
  const rightOpen = useAppStore((s) => s.rightOpen);
  const setRightOpen = useAppStore((s) => s.setRightOpen);
  const setBuySellMenu = useAppStore((s) => s.setBuySellMenu);
  const showBuySell = useAppStore((s) => s.chartSettings.showBuySell);
  // The topbar theme switch reads the resolved app theme (string selector — no
  // re-render on unrelated color tweaks).
  const themeName = useAppStore((s) => velaThemeNameFromAppSettings(s.appSettings));
  const isWhiteTheme = themeName === "light" || themeName === "classic";
  // Crescent angle in degrees; only ever grows — see `themeTurns`.
  const [themeAngle, setThemeAngle] = useState(0);
  useEffect(() => {
    const step = Math.max(
      0,
      THEME_CYCLE.indexOf(themeName as (typeof THEME_CYCLE)[number]),
    );
    if (themeTurnedTo === themeName) {
      // Our own click: keep the cumulative angle so the sweep stays clockwise.
      setThemeAngle(THEME_STEP_DEG * themeTurns);
      return;
    }
    // Mounted on a persisted theme, or one picked in the chart-settings dialog:
    // re-anchor the crescent to that theme's resting bearing.
    themeTurnedTo = themeName;
    themeTurns = Math.max(themeTurns, step);
    setThemeAngle(THEME_STEP_DEG * themeTurns);
  }, [themeName]);
  const watchlist = useAppStore((s) => s.watchlist);
  const addToWatchlist = useAppStore((s) => s.addToWatchlist);
  const removeFromWatchlist = useAppStore((s) => s.removeFromWatchlist);
  const patchChartSettings = useAppStore((s) => s.patchChartSettings);
  const candleStyle = useAppStore((s) => s.chartSettings.candleStyle);
  const replay = useAppStore((s) => s.replay);
  const replaySeeking = useAppStore((s) => s.replaySeeking);
  const stopReplay = useAppStore((s) => s.stopReplay);
  const setReplaySeeking = useAppStore((s) => s.setReplaySeeking);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const indicatorSettingsId = useAppStore((s) => s.indicatorSettingsId);
  const drawingSettingsTarget = useAppStore((s) => s.drawingSettingsTarget);
  const brokerDialogOpen = useAppStore((s) => s.brokerDialogOpen);
  const tfRef = useRef<HTMLDivElement>(null);
  const styleRef = useRef<HTMLDivElement>(null);
  const draggedIconRef = useRef<TopbarIconId | null>(null);
  const [iconOrder, setIconOrder] = useState<TopbarIconId[]>(() => [...TOPBAR_ICON_IDS]);
  const [draggingIcon, setDraggingIcon] = useState<TopbarIconId | null>(null);
  const [tfMore, setTfMore] = useState(false);
  const [styleOpen, setStyleOpen] = useState(false);
  const starred = watchlist.includes(pane.symbol);
  const tfLabel = TIMEFRAMES.find((t) => t.id === pane.timeframe)?.label ?? pane.timeframe;

  const closeAllMenus = () => {
    setTfMore(false);
    setStyleOpen(false);
    setIndicatorMenuOpen(false);
    closeMenus();
  };

  const toggleTfMore = () => {
    const next = !tfMore;
    closeAllMenus();
    if (settingsOpen) setSettingsOpen(false);
    if (next) setTfMore(true);
  };

  const toggleStyleOpen = () => {
    const next = !styleOpen;
    closeAllMenus();
    if (settingsOpen) setSettingsOpen(false);
    if (next) setStyleOpen(true);
  };

  const toggleIndicatorMenu = () => {
    const next = !indicatorMenuOpen;
    closeAllMenus();
    if (settingsOpen) setSettingsOpen(false);
    if (next) setIndicatorMenuOpen(true);
  };

  /**
   * VELA's symbol search dialog, hosted by the workspace (the shell used to draw its own
   * popover here). It targets the ACTIVE cell, which the shell keeps aligned with the
   * store, and its rows are the futures-only provider index — same dialog a bare
   * keystroke over the grid opens, so there is one search UI to learn and maintain.
   */
  const openSymbolSearch = () => {
    closeAllMenus();
    if (settingsOpen) setSettingsOpen(false);
    getWorkspace()?.openSymbolSearch();
  };

  const toggleSettings = () => {
    closeAllMenus();
    if (settingsOpen) setSettingsOpen(false);
    // Open Vela's native settings dialog — the ONE settings panel: built-in
    // tabs plus the full MAWS section set (Status line, Labels and Alerts,
    // Chart chrome, Theme, Trading, Event sources) contributed as host
    // sections on every chart mount.
    getChart(pane.id)?.renderer.openSettings();
  };

  const placeMarket = (side: "buy" | "sell", price: number, qtyOverride?: number) => {
    const trading = resolveSymbolTrading(pane.symbol);
    const qty = qtyOverride ?? resolveOrderQty(pane.symbol, price);
    if (!(qty > 0)) return;
    // One id per user submit action; reused if this action is retried.
    const clientOrderId = newClientOrderId();
    if (trading.confirmOrders && !useAppStore.getState().chartSettings.oneClickTrading) {
      const ok = window.confirm(
        `${side === "buy" ? "Buy" : "Sell"} ${pane.symbol} · margin ${formatMarginLabel(pane.symbol)} @ market?`,
      );
      if (!ok) return;
    }
    submitOrderFromUi({
      symbol: pane.symbol,
      side,
      type: trading.defaultOrderType === "limit" ? "limit" : "market",
      price,
      qty,
      clientOrderId,
    });
  };

  useEffect(() => {
    if (settingsOpen || indicatorSettingsId || drawingSettingsTarget || brokerDialogOpen) {
      setTfMore(false);
      setStyleOpen(false);
      setIndicatorMenuOpen(false);
    }
  }, [
    settingsOpen,
    indicatorSettingsId,
    drawingSettingsTarget,
    brokerDialogOpen,
    setIndicatorMenuOpen,
  ]);

  useEffect(() => {
    setIconOrder(loadTopbarIconOrder());
  }, []);

  const toolbarIcons: Record<TopbarIconId, ReactNode> = {
    screenshot: (
      <ToolbarBtn
        label="Screenshot"
        className="rounded-full"
        onClick={() => {
          closeAllMenus();
          getWorkspace()?.downloadScreenshot?.();
        }}
      >
        <Camera size={15} />
      </ToolbarBtn>
    ),
    fullscreen: (
      <ToolbarBtn
        label="Fullscreen"
        className="rounded-full"
        onClick={() => {
          closeAllMenus();
          if (document.fullscreenElement) void document.exitFullscreen();
          else void document.documentElement.requestFullscreen();
        }}
      >
        <Maximize size={15} />
      </ToolbarBtn>
    ),
    theme: (
      <ToolbarBtn
        label={`Theme · ${THEME_LABEL[themeName] ?? "Muted"}`}
        className="rounded-full"
        onClick={() => {
          closeAllMenus();
          const current = Math.max(0, THEME_CYCLE.indexOf(themeName as (typeof THEME_CYCLE)[number]));
          const step = (current + 1) % THEME_CYCLE.length;
          // Advance the cumulative turn to the next stop, keeping the angle
          // strictly increasing (never a rewind back to 0°).
          themeTurns = Math.max(themeTurns + 1, step);
          themeTurnedTo = THEME_CYCLE[step];
          setThemeAngle(THEME_STEP_DEG * themeTurns);
          const next = THEME_CYCLE[step] as ThemeName;
          const currentSettings = useAppStore.getState().appSettings;
          const nextSettings = applyVelaThemeEverywhere(
            next,
            currentSettings.fontFamily,
            currentSettings.uiFontScale,
          );
          useAppStore
            .getState()
            .setAppSettings({
              ...nextSettings,
              advancedColors: currentSettings.advancedColors,
            });
          applyThemeToCharts(next);
        }}
      >
        <ThemeIcon rotation={themeAngle} />
      </ToolbarBtn>
    ),
    tradestate: showBuySell ? (
      <BuySellStrip
        symbol={pane.symbol}
        onSell={(price, qty) => placeMarket("sell", price, qty)}
        onBuy={(price, qty) => placeMarket("buy", price, qty)}
        onContextMenu={(x, y) => {
          closeAllMenus();
          setBuySellMenu({ x, y, symbol: pane.symbol });
        }}
      />
    ) : null,
    settings: (
      <ToolbarBtn
        label="Settings"
        className="rounded-full"
        onClick={toggleSettings}
      >
        <Settings size={15} />
      </ToolbarBtn>
    ),
    template: (
      <VelaTemplateMenu />
    ),
  };

  const dropIcon = (target: TopbarIconId, clientX: number, targetRect: DOMRect) => {
    const dragged = draggedIconRef.current;
    if (!dragged || dragged === target) return;
    const fromIndex = iconOrder.indexOf(dragged);
    const targetIndex = iconOrder.indexOf(target);
    if (fromIndex < 0 || targetIndex < 0) return;

    const nextOrder = [...iconOrder];
    nextOrder.splice(fromIndex, 1);
    let insertIndex = targetIndex + (clientX >= targetRect.left + targetRect.width / 2 ? 1 : 0);
    if (insertIndex > fromIndex) insertIndex--;
    nextOrder.splice(insertIndex, 0, dragged);
    setIconOrder(nextOrder);
    try {
      localStorage.setItem(TOPBAR_ICON_ORDER_KEY, JSON.stringify(nextOrder));
    } catch {
      /* The current session order still applies when storage is unavailable. */
    }
  };

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;

      if (tfMore && !tfRef.current?.contains(t)) {
        setTfMore(false);
      }
      if (styleOpen && !styleRef.current?.contains(t)) {
        setStyleOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [
    tfMore,
    styleOpen,
    indicatorMenuOpen,
    setIndicatorMenuOpen,
  ]);

  return (
    <header className="relative z-40 flex min-h-[30px] shrink-0 flex-wrap items-center gap-1 overflow-visible border-b border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-[1px] text-[var(--app-text)]">
      <MawsProductMenu />
      <span className="relative z-[2] top-sep" />
      <WorkspaceSwitcher />
      <span className="relative z-[2] top-sep" />

      <button
        type="button"
        data-symbol-search-trigger
        onClick={openSymbolSearch}
        style={
          {
            "--feed-color": feedHealth.color,
            boxShadow:
              "inset 0 0 0 1px color-mix(in srgb, var(--feed-color) 40%, transparent)",
          } as CSSProperties
        }
        title={`Market feed status: ${feedHealth.label}`}
        data-feed-state={feedHealth.state}
        className="relative z-[2] flex h-[28px] shrink-0 items-center rounded-full bg-[color-mix(in_srgb,var(--feed-color)_18%,var(--app-elevated))] px-3 hover:bg-[color-mix(in_srgb,var(--feed-color)_28%,var(--app-elevated))]"
      >
        {/* Market-feed health colours the pill itself: live, connecting,
            delayed, or reconnecting, matching the order gate. */}
        <span className="min-w-0 truncate text-left text-[length:var(--app-fs-13)] font-semibold">{formatTicker(pane.symbol)}</span>
      </button>

      <button
        type="button"
        title={starred ? "Remove from watchlist" : "Add to watchlist"}
        className={`relative z-[2] ml-1 flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-full transition-colors ${
          isWhiteTheme
            ? "text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
            : "text-(--app-muted) hover:text-white"
        }`}
        onClick={() => {
          closeAllMenus();
          if (starred) removeFromWatchlist(pane.symbol);
          else addToWatchlist(pane.symbol);
        }}
      >
        <Diamond
          size={14}
          color={starred ? (isWhiteTheme ? "var(--app-text)" : "#ffffff") : "currentColor"}
          fill={starred ? (isWhiteTheme ? "var(--app-text)" : "#ffffff") : "none"}
          strokeWidth={1.6}
        />
      </button>

      <span className="relative z-[2] top-sep" />

      <div className="relative z-[2] flex shrink-0 items-center">
        {BAR_TFS.map((id) => {
          const tf = TIMEFRAMES.find((t) => t.id === id)!;
          const on = pane.timeframe === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                closeAllMenus();
                setTimeframe(id);
              }}
              className={`h-[26px] rounded-[4px] px-2 text-[length:var(--app-fs-13)] transition-colors ${
                isWhiteTheme
                  ? on
                    ? "bg-(--app-hover) text-(--app-text)"
                    : "text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
                  : on
                    ? "text-white"
                    : "text-(--app-muted) hover:text-white"
              }`}
            >
              {tf.label}
            </button>
          );
        })}
        <div className="relative" ref={tfRef}>
          <button
            type="button"
            className={`flex h-[26px] w-[20px] items-center justify-center rounded-[4px] transition-colors ${
              isWhiteTheme
                ? "text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
                : "text-(--app-muted) hover:text-white"
            }`}
            onClick={toggleTfMore}
          >
            <ChevronDown size={12} />
          </button>
          {tfMore && (
            <div className="menu" data-dropdown-open>
              {MORE_TFS.map((id) => {
                const tf = TIMEFRAMES.find((t) => t.id === id)!;
                return (
                  <button
                    key={id}
                    type="button"
                    className="menu-row w-full"
                    onClick={() => {
                      setTimeframe(id);
                      setTfMore(false);
                    }}
                  >
                    {tf.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {!BAR_TFS.includes(pane.timeframe) && (
          <span className="ml-1 text-[length:var(--app-fs-11)] text-(--app-muted)">{tfLabel}</span>
        )}

        <span className="top-sep" />

        <div className="relative" ref={styleRef}>
          <ToolbarBtn
            label="Chart type"
            active={styleOpen}
            onClick={toggleStyleOpen}
          >
            <ChartStyleIcon id={candleStyle} />
          </ToolbarBtn>
          {styleOpen && (
            <div className="menu min-w-[200px]" data-dropdown-open>
              {CHART_STYLES.map((s) => {
                const on = candleStyle === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    className="menu-row w-full"
                    onClick={() => {
                      if (s.id === "solid" || s.id === "heikinashi") {
                        patchChartSettings({
                          candleStyle: s.id,
                          bodyVisible: true,
                          borderVisible: false,
                          wickVisible: true,
                          bodyUpColor: "var(--app-up)",
                          bodyDownColor: "var(--app-down)",
                          borderUpColor: "var(--app-up)",
                          borderDownColor: "var(--app-down)",
                          wickUpColor: "var(--app-up)",
                          wickDownColor: "var(--app-down)",
                        });
                      } else if (s.id === "hollow") {
                        patchChartSettings({
                          candleStyle: s.id,
                          bodyVisible: true,
                          borderVisible: true,
                          wickVisible: true,
                          bodyUpColor: "#b2b5be",
                          bodyDownColor: "var(--app-muted)",
                          borderUpColor: "#b2b5be",
                          borderDownColor: "var(--app-muted)",
                          wickUpColor: "#b2b5be",
                          wickDownColor: "var(--app-muted)",
                        });
                      } else {
                        patchChartSettings({ candleStyle: s.id });
                      }
                      setStyleOpen(false);
                    }}
                  >
                    <ChartStyleIcon id={s.id} className="text-(--app-muted)" />
                    <span className="flex-1 text-left">{s.label}</span>
                    {on ? <span className="text-[length:var(--app-fs-12)] text-(--app-text)">✓</span> : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <span className="top-sep" />

        <VelaLayoutButton />

        <span className="top-sep" />

        <ToolbarBtn
          label="Indicators"
          active={indicatorMenuOpen}
          onClick={toggleIndicatorMenu}
          className="gap-1 px-2"
        >
          <IndicatorsIcon />
          Indicators
        </ToolbarBtn>

        <span className="top-sep" />

        <ToolbarBtn
          label="Replay"
          className="gap-1 px-2"
          active={Boolean(replay) || replaySeeking}
          onClick={() => {
            closeAllMenus();
            if (replay) {
              // Stop active replay — also stop Vela so live data resumes.
              const workspaceReplay = getWorkspace()?.replay;
              if (workspaceReplay?.state.active) workspaceReplay.stop();
              else {
                const chart = getChart(pane.id)?.vela;
                if (chart?.replay.state.active) chart.replay.stop();
              }
              stopReplay();
              return;
            }
            if (replaySeeking) {
              setReplaySeeking(false);
              return;
            }
            // Enter seek mode: the ReplaySeekOverlay takes over from here.
            setReplaySeeking(true);
          }}
        >
          <Rewind size={14} />
          Replay
        </ToolbarBtn>

        <span className="top-sep" />
      </div>

      {/* Vela's native drawing bar (horizontal, top-docked) — one shared bar for the
          active pane, Vela-owned state; the MAWS extras (undo/redo/hide/Clear) ride
          in its row and are all drag-reorderable with the tools. */}
      {/* The slot asks for no width of its own (flex-basis 0): the bar yields space
          to the fixed blocks beside it and trims its row into the "More tools"
          flyout (`fitBarToSlot`), so the header stays on one line. 190px is the
          width its pinned controls need — below that the header wraps rather than
          letting the row paint over the icon cluster. */}
      <div className="relative z-[2] mx-1 flex min-w-[190px] flex-1 items-center">
        <VelaDrawingBar />
      </div>

      <div className="relative z-[2] flex shrink-0 items-center gap-1">
        {iconOrder.map((id) => (
          <div
            key={id}
            data-toolbar-icon={id}
            draggable
            className={`flex shrink-0 cursor-grab items-center active:cursor-grabbing ${
              draggingIcon === id ? "opacity-40" : ""
            }`}
            onDragStart={(event) => {
              draggedIconRef.current = id;
              setDraggingIcon(id);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", id);
            }}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              dropIcon(id, event.clientX, event.currentTarget.getBoundingClientRect());
            }}
            onDragEnd={() => {
              draggedIconRef.current = null;
              setDraggingIcon(null);
            }}
          >
            {toolbarIcons[id]}
          </div>
        ))}
        <button
          type="button"
          className={`ml-1 flex h-[28px] w-[30px] shrink-0 items-center justify-center rounded-[4px] transition-colors ${
            isWhiteTheme
              ? "text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
              : "text-(--app-muted) hover:text-white"
          }`}
          title={rightOpen ? "Hide right side" : "Show right side"}
          aria-label={rightOpen ? "Hide right side" : "Show right side"}
          aria-pressed={rightOpen}
          // Hide stows whatever is on screen — full panel or just the docked
          // icon rail; show restores the whole side (setRightOpen does both).
          onClick={() => setRightOpen(!rightOpen)}
        >
          <ChevronsLeft
            size={16}
            className={`transition-transform duration-150 ease-out ${
              rightOpen ? "rotate-180" : "rotate-0"
            }`}
          />
        </button>
      </div>
    </header>
  );
}
