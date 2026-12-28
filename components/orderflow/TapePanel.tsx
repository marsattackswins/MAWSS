"use client";

/**
 * Order-flow tape — display only.
 *
 * Rows come from the public aggTrade stream for the ACTIVE pane's symbol. The
 * panel never sends anything to an order endpoint. Closing it closes its socket
 * (the subscription lives in `useTapeFeed`).
 *
 * - Trade side is conveyed by the price, a full-row side tint and a dedicated
 *   bar column whose length is the trade size (strong buy/sell colour).
 * - Big prints (above the rolling 95th percentile) use a heavier weight; the
 *   size bar already shows their size.
 * - Pausing freezes the painted rows (on hover, or after scrolling); trades
 *   keep being deduped while paused so resuming never replays them.
 */
import { memo, useState, useSyncExternalStore } from "react";
import { DomLadderView } from "@/components/orderflow/DomLadderPanel";
import { OrderflowFooter } from "@/components/orderflow/OrderflowFooter";
import { OrderflowInspectionCard } from "@/components/orderflow/OrderflowInspectionCard";
import { PanelEmpty, PanelWaiting } from "@/components/ui/panel-states";
import { formatPrice } from "@/lib/maws/feed";
import { getSymbol } from "@/lib/maws/universe";
import { useAppStore } from "@/lib/store";
import {
  formatLiquidationSummaryTooltip,
  formatNotionalUsd,
  formatTradeClock,
  formatTradeQty,
  formatVolumeTotal,
} from "@/lib/orderflow/format";
import { LIQUIDATION_SUMMARY_WINDOWS } from "@/lib/orderflow/liquidation-model";
import { useLiquidationFeed, useTapeFeed } from "@/lib/orderflow/use-orderflow";
import {
  getLinkedInspection,
  setLinkedInspection,
  subscribeLinkedInspection,
} from "@/lib/orderflow/linked-inspection";
import type { TapeRow } from "@/lib/orderflow/tape-model";
import type { Liquidation } from "@/lib/orderflow/liquidation";

const SIZE_FILTERS = [
  { value: 0, label: "All sizes" },
  { value: 1_000, label: "$1K+" },
  { value: 10_000, label: "$10K+" },
  { value: 100_000, label: "$100K+" },
  { value: 250_000, label: "$250K+" },
  { value: 500_000, label: "$500K+" },
  { value: 1_000_000, label: "$1M+" },
];

type SizeUnit = "usd" | "base";
type TapePanelView = "tape" | "liquidations" | "dom";

/**
 * Shared grids for header and rows. Every gap is the same (gap-x-2, 8px) and
 * the outer padding is the same (px-2, 8px). The Size track takes the
 * leftover width, so no column is squeezed against its neighbour.
 */
const TAPE_GRID = "grid grid-cols-[48px_60px_minmax(88px,1fr)] items-center gap-x-6 px-2";
const LIQUIDATION_GRID =
  "grid grid-cols-[48px_60px_minmax(88px,1fr)] items-center gap-x-6 px-2";


/** Click order of the one view switch: each click moves to the next view. */
const VIEW_ORDER: readonly TapePanelView[] = ["tape", "liquidations", "dom"];
const VIEW_LABEL: Record<TapePanelView, string> = {
  tape: "Tape",
  liquidations: "Liquidations",
  dom: "DOM",
};

/** Ready-made colours: built once, so a live row never re-parses a tint. */
const SIDE_COLOR: Record<TapeRow["side"], string> = {
  buy: "var(--app-up)",
  sell: "var(--app-down)",
};
const SIDE_TINT: Record<TapeRow["side"], string> = {
  buy: "color-mix(in srgb, var(--app-up) 12%, transparent)",
  sell: "color-mix(in srgb, var(--app-down) 12%, transparent)",
};
const LIQUIDATION_COLOR: Record<Liquidation["side"], string> = {
  long: "var(--app-down)",
  short: "var(--app-up)",
};
const LIQUIDATION_TINT: Record<Liquidation["side"], string> = {
  long: "color-mix(in srgb, var(--app-down) 12%, transparent)",
  short: "color-mix(in srgb, var(--app-up) 12%, transparent)",
};

function maxVisibleNotional(rows: ReadonlyArray<{ price: number; qty: number }>): number {
  return rows.reduce((maximum, row) => {
    const notional = row.price * row.qty;
    return Number.isFinite(notional) ? Math.max(maximum, notional) : maximum;
  }, 0);
}

function rowOverlayPercent(notionalUsd: number, maximumUsd: number): number {
  if (
    !Number.isFinite(notionalUsd) ||
    !Number.isFinite(maximumUsd) ||
    notionalUsd <= 0 ||
    maximumUsd <= 0
  ) {
    return 0;
  }
  return Math.max(2, Math.min(100, (notionalUsd / maximumUsd) * 100));
}

function TradeSizeBar({
  notionalUsd,
  maximumUsd,
  color,
}: {
  notionalUsd: number;
  maximumUsd: number;
  color: string;
}) {
  const percent = rowOverlayPercent(notionalUsd, maximumUsd);
  if (!(percent > 0)) return null;
  return (
    <span
      aria-hidden="true"
      data-trade-bar=""
      data-trade-bar-width={`${Math.round(percent * 10) / 10}%`}
      className="pointer-events-none absolute top-1/2 left-0 h-[10px] -translate-y-1/2 rounded-[1px]"
      style={{ width: `${percent}%`, minWidth: 2, background: color }}
    />
  );
}

/** Full-row side tint: covers the whole row and never shows trade size. */
function RowOverlay({ tint }: { tint: string }) {
  return (
    <span
      aria-hidden="true"
      data-row-overlay=""
      className="pointer-events-none absolute inset-0 z-0"
      style={{ backgroundColor: tint }}
    />
  );
}

/**
 * Memoised: existing rows keep the same object from the model, so a live print
 * only mounts the new top row instead of re-rendering the whole tape.
 */
const TapeRowView = memo(function TapeRowView({
  row,
  symbol,
  timezone,
  baseAsset,
  sizeUnit,
  maxNotionalUsd,
  paneId,
}: {
  row: TapeRow;
  symbol: string;
  timezone: string;
  baseAsset: string;
  sizeUnit: SizeUnit;
  maxNotionalUsd: number;
  paneId: string;
}) {
  const selection = useSyncExternalStore(
    subscribeLinkedInspection,
    getLinkedInspection,
    getLinkedInspection,
  );
  const selected = selection?.paneId === paneId && selection.source === "trade" && selection.id === String(row.id);
  const tradeSelection = (pinned: boolean) => ({
    paneId,
    symbol,
    timeMs: row.timeMs,
    price: row.price,
    source: "trade" as const,
    id: String(row.id),
    side: row.side,
    detail: `${formatTradeQty(row.qty)} ${baseAsset} · ${formatVolumeTotal(row.price * row.qty)} USDT notional`,
    quantity: row.qty,
    unit: baseAsset,
    notionalUsd: row.price * row.qty,
    big: row.big || undefined,
    pinned,
  });
  const hoverTrade = () => {
    if (selected) return;
    setLinkedInspection(tradeSelection(false));
  };
  const leaveTrade = () => {
    const current = getLinkedInspection();
    if (current?.paneId === paneId && current.source === "trade" && current.id === String(row.id) && !current.pinned) {
      setLinkedInspection(null);
    }
  };
  const selectTrade = () => {
    if (selected && selection?.pinned) {
      setLinkedInspection(null);
      return;
    }
    setLinkedInspection(tradeSelection(true));
  };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${formatTradeClock(row.timeMs, timezone)}, ${row.side} ${formatPrice(symbol, row.price)}, ${sizeUnit === "usd" ? formatVolumeTotal(row.price * row.qty) : formatTradeQty(row.qty)}${row.big ? ", big print" : ""}`}
      aria-pressed={selected}
      data-linked-selection={selected ? "true" : undefined}
      onMouseEnter={hoverTrade}
      onMouseLeave={leaveTrade}
      onClick={selectTrade}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectTrade();
        }
      }}
      data-side={row.side}
      data-big={row.big ? "true" : undefined}
      className={`of-row-in relative isolate cursor-pointer overflow-hidden text-[length:var(--app-fs-11)] tabular-nums${selected ? " bg-(--app-hover)" : ""}`}
    >
      <RowOverlay tint={SIDE_TINT[row.side]} />
      <div className={`relative z-10 ${TAPE_GRID} py-[2px]`}>
        <span className="text-(--app-muted)">{formatTradeClock(row.timeMs, timezone)}</span>
        <span className={`min-w-0 truncate text-(--app-muted)${row.big ? " font-semibold" : ""}`}>
          {formatPrice(symbol, row.price)}
        </span>
        <span className="relative flex h-full min-w-0 items-center justify-end overflow-hidden">
          <TradeSizeBar
            notionalUsd={row.price * row.qty}
            maximumUsd={maxNotionalUsd}
            color={SIDE_COLOR[row.side]}
          />
          <span className="relative z-10 truncate text-(--app-text)">
            {sizeUnit === "usd"
              ? formatVolumeTotal(row.price * row.qty)
              : formatTradeQty(row.qty)}
          </span>
        </span>
      </div>
    </div>
  );
});

const LiquidationRowView = memo(function LiquidationRowView({
  row,
  symbol,
  timezone,
  baseAsset,
  sizeUnit,
  maxNotionalUsd,
  paneId,
}: {
  row: Liquidation;
  symbol: string;
  timezone: string;
  baseAsset: string;
  sizeUnit: SizeUnit;
  maxNotionalUsd: number;
  paneId: string;
}) {
  const label = row.side === "long" ? "Long" : "Short";
  const selection = useSyncExternalStore(subscribeLinkedInspection, getLinkedInspection, getLinkedInspection);
  const selected = selection?.paneId === paneId && selection.source === "liquidation" && selection.id === String(row.id);
  const liquidationSelection = (pinned: boolean) => ({
    paneId,
    symbol,
    timeMs: row.timeMs,
    price: row.price,
    source: "liquidation" as const,
    id: String(row.id),
    side: row.side,
    detail: `${formatTradeQty(row.qty)} ${baseAsset} · ${formatVolumeTotal(row.price * row.qty)} USDT notional`,
    quantity: row.qty,
    unit: baseAsset,
    notionalUsd: row.price * row.qty,
    pinned,
  });
  const hoverLiquidation = () => {
    if (selected) return;
    setLinkedInspection(liquidationSelection(false));
  };
  const leaveLiquidation = () => {
    const current = getLinkedInspection();
    if (current?.paneId === paneId && current.source === "liquidation" && current.id === String(row.id) && !current.pinned) {
      setLinkedInspection(null);
    }
  };
  const selectLiquidation = () => {
    if (selected && selection?.pinned) {
      setLinkedInspection(null);
      return;
    }
    setLinkedInspection(liquidationSelection(true));
  };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${formatTradeClock(row.timeMs, timezone)}, ${label.toLowerCase()} liquidation ${formatPrice(symbol, row.price)}`}
      aria-pressed={selected}
      data-linked-selection={selected ? "true" : undefined}
      onMouseEnter={hoverLiquidation}
      onMouseLeave={leaveLiquidation}
      onClick={selectLiquidation}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectLiquidation();
        }
      }}
      data-liquidation-side={row.side}
      className={`of-row-in relative isolate cursor-pointer overflow-hidden text-[length:var(--app-fs-11)] tabular-nums${selected ? " bg-(--app-hover)" : ""}`}
    >
      <RowOverlay tint={LIQUIDATION_TINT[row.side]} />
      <div className={`relative z-10 ${LIQUIDATION_GRID} py-[2px]`}>
        <span className="text-(--app-muted)">{formatTradeClock(row.timeMs, timezone)}</span>
        <span className="truncate text-(--app-muted)">
          {formatPrice(symbol, row.price)}
        </span>
        <span className="relative flex h-full min-w-0 items-center justify-end overflow-hidden">
          <TradeSizeBar
            notionalUsd={row.price * row.qty}
            maximumUsd={maxNotionalUsd}
            color={LIQUIDATION_COLOR[row.side]}
          />
          <span className="relative z-10 truncate text-(--app-text)">
            {sizeUnit === "usd"
              ? formatVolumeTotal(row.price * row.qty)
              : formatTradeQty(row.qty)}
          </span>
        </span>
      </div>
    </div>
  );
});

export function TapePanel() {
  const paneId = useAppStore((s) => s.activePaneId);
  const symbol = useAppStore(
    (s) => s.panes.find((p) => p.id === s.activePaneId)?.symbol ?? "",
  );
  const timezone = useAppStore((s) => s.chartSettings.timezone);
  const [hoverPaused, setHoverPaused] = useState(false);
  const [scrollPaused, setScrollPaused] = useState(false);
  const [view, setView] = useState<TapePanelView>("tape");
  const minimumNotionalUsd = useAppStore((s) => s.orderflowMinNotionalUsd);
  const setMinimumNotionalUsd = useAppStore((s) => s.setOrderflowMinNotionalUsd);
  const sizeUnit = useAppStore((s) => s.orderflowSizeUnit);
  const setSizeUnit = useAppStore((s) => s.setOrderflowSizeUnit);
  const [controlsHost, setControlsHost] = useState<HTMLSpanElement | null>(null);
  const paused = hoverPaused || scrollPaused;
  // Only the visible view repaints: a hidden list keeps ingesting but never
  // re-renders on every frame of the other feed.
  const tape = useTapeFeed(symbol, paused || view !== "tape", minimumNotionalUsd);
  const liquidations = useLiquidationFeed(
    symbol,
    paused || view !== "liquidations",
    minimumNotionalUsd,
  );
  const tapeMaxNotional = maxVisibleNotional(tape.snapshot.rows);
  const liquidationMaxNotional = maxVisibleNotional(liquidations.snapshot.rows);
  const liquidationSummary = liquidations.snapshot.summary;
  const baseAsset = symbol ? getSymbol(symbol).base : "";

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-[var(--app-panel)]">
      <div className="flex min-h-[28px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1">
        <button
          type="button"
          data-testid="view-switch"
          data-view={view}
          aria-label={`Order-flow view: ${VIEW_LABEL[view]}. Click to switch.`}
          title="Switch view: Tape, Liquidations, DOM"
          onClick={() =>
            setView(VIEW_ORDER[(VIEW_ORDER.indexOf(view) + 1) % VIEW_ORDER.length])
          }
          className="shrink-0 rounded-[4px] px-1.5 py-[2px] text-[length:var(--app-fs-11)] font-semibold hover:bg-(--app-hover)"
          style={{ background: "var(--app-hover)", color: "var(--app-text)" }}
        >
          {VIEW_LABEL[view]}
        </button>
        <span ref={setControlsHost} className="ml-auto flex shrink-0 items-center gap-1.5">
          {view !== "dom" ? (
            <>
              <select
                aria-label="Minimum trade size"
                data-testid="tape-size-filter"
                value={minimumNotionalUsd}
                onChange={(event) => setMinimumNotionalUsd(Number(event.target.value))}
                title="Filter by estimated USDT value (price × quantity)"
                className="h-[21px] min-w-0 rounded border px-1 text-[length:var(--app-fs-10)] text-(--app-text)"
                style={{ borderColor: "var(--app-border)", background: "var(--app-bg)" }}
              >
                {SIZE_FILTERS.map((filter) => (
                  <option key={filter.value} value={filter.value}>
                    {filter.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label="Toggle trade size unit"
                aria-pressed={sizeUnit === "base"}
                data-testid="tape-size-unit"
                onClick={() => setSizeUnit(sizeUnit === "usd" ? "base" : "usd")}
                title={sizeUnit === "usd" ? `Switch to ${baseAsset || "coin"} size` : "Switch to USD size"}
                className="h-[21px] rounded px-1 text-[length:var(--app-fs-10)] font-semibold text-(--app-text) hover:bg-(--app-hover)"
              >
                {sizeUnit === "usd" ? "USD" : baseAsset || "Coin"}
              </button>
            </>
          ) : null}
        </span>
      </div>

      {/* The ladder stays mounted while the Order Flow panel is open, so its
          depth stream and model are already live when DOM is selected. */}
      <div
        key="dom"
        className={`min-h-0 flex-1 border-t border-(--app-border)${view === "dom" ? " of-view-in" : ""}`}
        style={{ display: view === "dom" ? undefined : "none" }}
        data-testid="dom-view"
      >
        <DomLadderView
          toolbarTarget={view === "dom" ? controlsHost : null}
          active={view === "dom"}
        />
      </div>
      {view === "dom" ? null : (
      <div
        key={view}
        data-testid={view === "tape" ? "tape-rows" : "liquidation-rows"}
        id="orderflow-view-content"
        role="log"
        aria-label={`${view === "tape" ? "Tape" : "Liquidations"} for ${symbol || "the active chart"}`}
        className="of-view-in min-h-0 flex-1 overflow-auto"
        onMouseEnter={() => setHoverPaused(true)}
        onMouseLeave={() => {
          setHoverPaused(false);
          setScrollPaused(false);
        }}
        onScroll={() => setScrollPaused(true)}
      >
        {view === "tape" ? (
          <>
            <div
              className={`sticky top-0 z-10 ${TAPE_GRID} bg-(--app-panel) py-1 text-[length:var(--app-fs-9)] font-semibold uppercase tracking-wide text-(--app-muted)`}
            >
              <span>Time</span>
              <span>Price</span>
              <span className="text-right" title="Bar length shows trade size">
                {sizeUnit === "usd" ? "Size USD" : `Size ${baseAsset}`}
              </span>
            </div>
            {!symbol ? (
              <PanelEmpty text="Open a chart to see its tape." hint="The tape follows the active chart's symbol." />
            ) : tape.snapshot.rows.length === 0 ? (
              tape.status === "connecting" ? (
                <PanelWaiting label="Connecting to the tape" rows={8} className="px-2 py-2" />
              ) : tape.snapshot.size > 0 && minimumNotionalUsd > 0 ? (
                <PanelEmpty
                  text="No trades match this size."
                  hint="Choose a lower minimum size to see more prints."
                />
              ) : (
                <PanelEmpty
                  text="No prints yet."
                  hint="Trades appear here as the exchange prints them."
                />
              )
            ) : (
              tape.snapshot.rows.map((row) => (
                <TapeRowView
                  key={`${row.id}-${row.timeMs}`}
                  row={row}
                  symbol={symbol}
                  timezone={timezone}
                  baseAsset={baseAsset}
                  sizeUnit={sizeUnit}
                  maxNotionalUsd={tapeMaxNotional}
                  paneId={paneId}
                />
              ))
            )}
          </>
        ) : (
          <>
            <div
              className={`sticky top-0 z-10 ${LIQUIDATION_GRID} bg-(--app-panel) py-1 text-[length:var(--app-fs-9)] font-semibold uppercase tracking-wide text-(--app-muted)`}
            >
              <span>Time</span>
              <span>Price</span>
              <span className="text-right" title="Bar length shows trade size">
                {sizeUnit === "usd" ? "Size USD" : `Size ${baseAsset}`}
              </span>
            </div>
            {!symbol ? (
              <PanelEmpty text="Open a chart to see liquidations." hint="The view follows the active chart's symbol." />
            ) : liquidations.snapshot.rows.length === 0 ? (
              liquidations.snapshot.size > 0 && minimumNotionalUsd > 0 ? (
                <PanelEmpty
                  text="No liquidations match this size."
                  hint="Choose a lower minimum size to see more reported events."
                />
              ) : (
                <PanelEmpty
                  text="No recent liquidations reported."
                  hint="Binance's public feed may omit some liquidation orders."
                />
              )
            ) : (
              liquidations.snapshot.rows.map((row) => (
                <LiquidationRowView
                  key={row.id}
                  row={row}
                  symbol={symbol}
                  timezone={timezone}
                  baseAsset={baseAsset}
                  sizeUnit={sizeUnit}
                  maxNotionalUsd={liquidationMaxNotional}
                  paneId={paneId}
                />
              ))
            )}
          </>
        )}
      </div>
      )}

      {view === "liquidations" && symbol && liquidationSummary ? (
        <div
          data-testid="liquidation-summary"
          role="group"
          aria-label="Liquidation notional by time window; an asterisk marks a window that is still filling"
          className="shrink-0 border-t border-(--app-border)"
        >
          <div className="grid grid-cols-[repeat(auto-fit,minmax(64px,1fr))] gap-px bg-(--app-border)">
            {LIQUIDATION_SUMMARY_WINDOWS.map(({ key, label }) => {
              const total = liquidationSummary[key];
              return (
                <div
                  key={key}
                  data-testid={`liquidation-summary-${key}`}
                  title={formatLiquidationSummaryTooltip(key, total)}
                  className="min-w-0 bg-(--app-panel) px-1.5 py-1.5"
                >
                  <div className="tabular-nums">
                    <div className="text-[length:var(--app-fs-9)] font-semibold uppercase tracking-wide text-(--app-muted)">
                      {label}{total.filling ? "*" : ""}
                    </div>
                    <div className="truncate text-[length:var(--app-fs-13)] font-bold leading-tight text-(--app-text)">
                      {formatNotionalUsd(total.totalUsd)}
                    </div>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-1 tabular-nums text-[length:var(--app-fs-9)]">
                    <span style={{ color: "var(--app-down)" }}>L</span>
                    <span className="truncate font-medium" style={{ color: "var(--app-down)" }}>
                      {formatNotionalUsd(total.longUsd)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-1 tabular-nums text-[length:var(--app-fs-9)]">
                    <span style={{ color: "var(--app-up)" }}>S</span>
                    <span className="truncate font-medium" style={{ color: "var(--app-up)" }}>
                      {formatNotionalUsd(total.shortUsd)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
      {view === "tape" ? <OrderflowFooter /> : null}
      <OrderflowInspectionCard paneId={paneId} symbol={symbol} scope="rows" />
    </div>
  );
}
