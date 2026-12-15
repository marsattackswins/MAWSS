"use client";

/**
 * Order-flow tape — display only.
 *
 * Rows come from the public aggTrade stream for the ACTIVE pane's symbol. The
 * panel never sends anything to an order endpoint. Closing it closes its socket
 * (the subscription lives in `useTapeFeed`).
 *
 * - Trade side is conveyed by the price and row tint to keep the tape compact.
 * - Big prints (above the rolling 95th percentile) carry a "big" tag and a
 *   heavier weight, not just a lighter colour.
 * - Pausing freezes the painted rows (on hover, or after scrolling); trades
 *   keep being deduped while paused so resuming never replays them.
 */
import { useState, useSyncExternalStore } from "react";
import { DomLadderView } from "@/components/orderflow/DomLadderPanel";
import { OrderflowFooter } from "@/components/orderflow/OrderflowFooter";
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

/** Click order of the one view switch: each click moves to the next view. */
const VIEW_ORDER: readonly TapePanelView[] = ["tape", "liquidations", "dom"];
const VIEW_LABEL: Record<TapePanelView, string> = {
  tape: "Tape",
  liquidations: "Liquidations",
  dom: "DOM",
};

function sideColor(side: TapeRow["side"]): string {
  return side === "buy" ? "var(--app-up)" : "var(--app-down)";
}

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

function RowOverlay({
  notionalUsd,
  maximumUsd,
  color,
}: {
  notionalUsd: number;
  maximumUsd: number;
  color: string;
}) {
  const percent = rowOverlayPercent(notionalUsd, maximumUsd);
  return (
    <span
      aria-hidden="true"
      data-row-overlay=""
      data-row-overlay-width={`${Math.round(percent * 10) / 10}%`}
      className="pointer-events-none absolute inset-y-0 left-0 z-0"
      style={{
        width: `${percent}%`,
        backgroundColor: `color-mix(in srgb, ${color} 24%, transparent)`,
      }}
    />
  );
}

function liquidationColor(side: Liquidation["side"]): string {
  return side === "long" ? "var(--app-down)" : "var(--app-up)";
}

function TapeRowView({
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
  const selected = selection?.paneId === paneId && selection.source === "trade" && selection.id === row.id;
  const selectTrade = () => {
    if (selected) {
      setLinkedInspection(null);
      return;
    }
    setLinkedInspection({
      paneId,
      symbol,
      timeMs: row.timeMs,
      price: row.price,
      source: "trade",
      id: row.id,
      side: row.side,
      detail: `${formatTradeQty(row.qty)} ${baseAsset} · ${formatVolumeTotal(row.price * row.qty)} USDT notional`,
      quantity: row.qty,
      unit: baseAsset,
      notionalUsd: row.price * row.qty,
    });
  };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${formatTradeClock(row.timeMs, timezone)}, ${row.side} ${formatPrice(symbol, row.price)}, ${sizeUnit === "usd" ? formatVolumeTotal(row.price * row.qty) : formatTradeQty(row.qty)}${row.big ? ", big print" : ""}`}
      aria-pressed={selected}
      data-linked-selection={selected ? "true" : undefined}
      onClick={selectTrade}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectTrade();
        }
      }}
      data-side={row.side}
      data-big={row.big ? "true" : undefined}
      title={row.big ? "Big print: above the rolling 95th percentile" : undefined}
      className={`relative isolate overflow-hidden border-t border-(--app-border) text-[11px] tabular-nums first:border-t-0${selected ? " bg-(--app-hover)" : ""}`}
    >
      <RowOverlay
        notionalUsd={row.price * row.qty}
        maximumUsd={maxNotionalUsd}
        color={sideColor(row.side)}
      />
      <div className="relative z-10 grid grid-cols-[58px_minmax(0,1fr)_64px] items-center gap-1 px-2 py-[2px]">
        <span className="text-(--app-muted)">{formatTradeClock(row.timeMs, timezone)}</span>
        <span className={row.big ? "flex min-w-0 items-baseline gap-1 font-semibold" : "flex min-w-0 items-baseline gap-1"}>
          <span className="truncate" style={{ color: sideColor(row.side) }}>
            {formatPrice(symbol, row.price)}
          </span>
          {row.big ? (
            <span className="shrink-0 text-[9px] font-bold uppercase tracking-wide text-(--app-meta)">
              big
            </span>
          ) : null}
        </span>
        <span
          className="text-right text-(--app-text)"
          title={sizeUnit === "usd" ? "Estimated USDT value (price × quantity)" : `${baseAsset} quantity`}
        >
          {sizeUnit === "usd"
            ? formatVolumeTotal(row.price * row.qty)
            : formatTradeQty(row.qty)}
        </span>
      </div>
    </div>
  );
}

function LiquidationRowView({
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
  const selected = selection?.paneId === paneId && selection.source === "liquidation" && selection.id === row.id;
  const selectLiquidation = () => {
    if (selected) {
      setLinkedInspection(null);
      return;
    }
    setLinkedInspection({
      paneId,
      symbol,
      timeMs: row.timeMs,
      price: row.price,
      source: "liquidation",
      id: row.id,
      side: row.side,
      detail: `${formatTradeQty(row.qty)} ${baseAsset} · ${formatVolumeTotal(row.price * row.qty)} USDT notional`,
      quantity: row.qty,
      unit: baseAsset,
      notionalUsd: row.price * row.qty,
    });
  };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${formatTradeClock(row.timeMs, timezone)}, ${label.toLowerCase()} liquidation ${formatPrice(symbol, row.price)}`}
      aria-pressed={selected}
      data-linked-selection={selected ? "true" : undefined}
      onClick={selectLiquidation}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectLiquidation();
        }
      }}
      data-liquidation-side={row.side}
      className={`relative isolate overflow-hidden border-t border-(--app-border) text-[11px] tabular-nums first:border-t-0${selected ? " bg-(--app-hover)" : ""}`}
      title={`Reported ${label.toLowerCase()} liquidation from Binance's public feed`}
    >
      <RowOverlay
        notionalUsd={row.price * row.qty}
        maximumUsd={maxNotionalUsd}
        color={liquidationColor(row.side)}
      />
      <div className="relative z-10 grid grid-cols-[52px_38px_minmax(0,1fr)_56px] items-center gap-1 px-2 py-[2px]">
        <span className="text-(--app-muted)">{formatTradeClock(row.timeMs, timezone)}</span>
        <span className="font-medium" style={{ color: liquidationColor(row.side) }}>
          {label}
        </span>
        <span className="truncate text-right text-(--app-text)">
          {formatPrice(symbol, row.price)}
        </span>
        <span
          className="text-right text-(--app-text)"
          title={sizeUnit === "usd" ? "Estimated USDT value (price × quantity)" : `${baseAsset} quantity`}
        >
          {sizeUnit === "usd"
            ? formatVolumeTotal(row.price * row.qty)
            : formatTradeQty(row.qty)}
        </span>
      </div>
    </div>
  );
}

export function TapePanel() {
  const paneId = useAppStore((s) => s.activePaneId);
  const symbol = useAppStore(
    (s) => s.panes.find((p) => p.id === s.activePaneId)?.symbol ?? "",
  );
  const timezone = useAppStore((s) => s.chartSettings.timezone);
  const [hoverPaused, setHoverPaused] = useState(false);
  const [scrollPaused, setScrollPaused] = useState(false);
  const [view, setView] = useState<TapePanelView>("tape");
  const [minimumNotionalUsd, setMinimumNotionalUsd] = useState(0);
  const sizeUnit = useAppStore((s) => s.orderflowSizeUnit);
  const setSizeUnit = useAppStore((s) => s.setOrderflowSizeUnit);
  const [controlsHost, setControlsHost] = useState<HTMLSpanElement | null>(null);
  const paused = hoverPaused || scrollPaused;
  const tape = useTapeFeed(symbol, paused, minimumNotionalUsd);
  const liquidations = useLiquidationFeed(symbol, paused, minimumNotionalUsd);
  const tapeMaxNotional = maxVisibleNotional(tape.snapshot.rows);
  const liquidationMaxNotional = maxVisibleNotional(liquidations.snapshot.rows);
  const liquidationSummary = liquidations.snapshot.summary;
  const baseAsset = symbol ? getSymbol(symbol).base : "";

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--app-panel)]">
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
          className="shrink-0 rounded-[4px] px-1.5 py-[2px] text-[11px] font-semibold hover:bg-(--app-hover)"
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
                className="h-[21px] min-w-0 rounded border px-1 text-[10px] text-(--app-text)"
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
                className="h-[21px] rounded px-1 text-[10px] font-semibold text-(--app-text) hover:bg-(--app-hover)"
              >
                {sizeUnit === "usd" ? "USD" : baseAsset || "Coin"}
              </button>
            </>
          ) : null}
        </span>
      </div>

      {view === "dom" ? (
        <div className="min-h-0 flex-1 border-t border-(--app-border)" data-testid="dom-view">
          <DomLadderView toolbarTarget={controlsHost} />
        </div>
      ) : (
      <div
        data-testid={view === "tape" ? "tape-rows" : "liquidation-rows"}
        id="orderflow-view-content"
        role="log"
        aria-label={`${view === "tape" ? "Tape" : "Liquidations"} for ${symbol || "the active chart"}`}
        className="min-h-0 flex-1 overflow-auto"
        onMouseEnter={() => setHoverPaused(true)}
        onMouseLeave={() => {
          setHoverPaused(false);
          setScrollPaused(false);
        }}
        onScroll={() => setScrollPaused(true)}
      >
        {view === "tape" ? (
          <>
            <div className="sticky top-0 z-10 grid grid-cols-[58px_minmax(0,1fr)_64px] items-center gap-1 border-b border-(--app-border) bg-(--app-panel) px-2 py-1 text-[9px] font-semibold uppercase tracking-wide text-(--app-muted)">
              <span>Time</span>
              <span>Price</span>
              <span className="text-right">{sizeUnit === "usd" ? "Size USD" : `Size ${baseAsset}`}</span>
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
            <div className="sticky top-0 z-10 grid grid-cols-[52px_38px_minmax(0,1fr)_56px] items-center gap-1 border-b border-(--app-border) bg-(--app-panel) px-2 py-1 text-[9px] font-semibold uppercase tracking-wide text-(--app-muted)">
              <span>Time</span>
              <span>Side</span>
              <span className="text-right">Price</span>
              <span className="text-right">{sizeUnit === "usd" ? "Size USD" : `Size ${baseAsset}`}</span>
            </div>
            {!symbol ? (
              <PanelEmpty text="Open a chart to see liquidations." hint="The view follows the active chart's symbol." />
            ) : liquidations.snapshot.rows.length === 0 ? (
              liquidations.status === "connecting" ? (
                <PanelWaiting label="Connecting to liquidations" rows={8} className="px-2 py-2" />
              ) : liquidations.snapshot.size > 0 && minimumNotionalUsd > 0 ? (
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
                    <div className="text-[9px] font-semibold uppercase tracking-wide text-(--app-muted)">
                      {label}{total.filling ? "*" : ""}
                    </div>
                    <div className="truncate text-[13px] font-bold leading-tight text-(--app-text)">
                      {formatNotionalUsd(total.totalUsd)}
                    </div>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-1 tabular-nums text-[9px]">
                    <span style={{ color: "var(--app-down)" }}>L</span>
                    <span className="truncate font-medium" style={{ color: "var(--app-down)" }}>
                      {formatNotionalUsd(total.longUsd)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-1 tabular-nums text-[9px]">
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
    </div>
  );
}
