"use client";

/**
 * Order-flow tape — display only.
 *
 * Rows come from the public aggTrade stream for the ACTIVE pane's symbol. The
 * panel never sends anything to an order endpoint. Closing it closes its socket
 * (the subscription lives in `useTapeFeed`).
 *
 * - Side is written as text ("Buy"/"Sell") as well as colour, so colour is
 *   never the only signal.
 * - Big prints (above the rolling 95th percentile) carry a "big" tag and a
 *   heavier weight, not just a lighter colour.
 * - Pausing freezes the painted rows (on hover, or after scrolling); trades
 *   keep being deduped while paused so resuming never replays them.
 */
import { useEffect, useState } from "react";
import { Activity, Pause, Play } from "lucide-react";
import { PanelEmpty, PanelWaiting } from "@/components/ui/panel-states";
import { formatPrice } from "@/lib/maws/feed";
import { formatTicker, getSymbol } from "@/lib/maws/universe";
import { useAppStore } from "@/lib/store";
import {
  formatAge,
  formatNotionalUsd,
  formatTradeClock,
  formatTradeQty,
  formatVolumeTotal,
} from "@/lib/orderflow/format";
import { LIQUIDATION_SUMMARY_WINDOWS } from "@/lib/orderflow/liquidation-model";
import { useLiquidationFeed, useTapeFeed } from "@/lib/orderflow/use-orderflow";
import type { OrderflowStatus } from "@/lib/orderflow/streams";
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
type TapePanelView = "tape" | "liquidations";

const STATUS_LABEL: Record<OrderflowStatus, string> = {
  idle: "Idle",
  connecting: "Connecting",
  live: "Live",
  stale: "Stale",
};

function statusColor(status: OrderflowStatus): string {
  if (status === "live") return "var(--app-up)";
  if (status === "stale") return "#f0b90b";
  return "var(--app-muted)";
}

/** One-second tick so "updated Ns ago" stays true without re-rendering per trade. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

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

function formatUtcMinute(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(11, 16);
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
}: {
  row: TapeRow;
  symbol: string;
  timezone: string;
  baseAsset: string;
  sizeUnit: SizeUnit;
  maxNotionalUsd: number;
}) {
  return (
    <div
      data-side={row.side}
      data-big={row.big ? "true" : undefined}
      title={row.big ? "Big print: above the rolling 95th percentile" : undefined}
      className="relative isolate overflow-hidden border-t border-(--app-border) text-[11px] tabular-nums first:border-t-0"
    >
      <RowOverlay
        notionalUsd={row.price * row.qty}
        maximumUsd={maxNotionalUsd}
        color={sideColor(row.side)}
      />
      <div className="relative z-10 grid grid-cols-[58px_minmax(0,1fr)_64px_44px] items-center gap-1 px-2 py-[2px]">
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
        <span className="text-right font-medium" style={{ color: sideColor(row.side) }}>
          {row.side === "buy" ? "Buy" : "Sell"}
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
}: {
  row: Liquidation;
  symbol: string;
  timezone: string;
  baseAsset: string;
  sizeUnit: SizeUnit;
  maxNotionalUsd: number;
}) {
  const label = row.side === "long" ? "Long" : "Short";
  return (
    <div
      data-liquidation-side={row.side}
      className="relative isolate overflow-hidden border-t border-(--app-border) text-[11px] tabular-nums first:border-t-0"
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
  const symbol = useAppStore(
    (s) => s.panes.find((p) => p.id === s.activePaneId)?.symbol ?? "",
  );
  const timezone = useAppStore((s) => s.chartSettings.timezone);
  const [hoverPaused, setHoverPaused] = useState(false);
  const [scrollPaused, setScrollPaused] = useState(false);
  const [manualPaused, setManualPaused] = useState(false);
  const [view, setView] = useState<TapePanelView>("tape");
  const [minimumNotionalUsd, setMinimumNotionalUsd] = useState(0);
  const [sizeUnit, setSizeUnit] = useState<SizeUnit>("usd");
  const paused = hoverPaused || scrollPaused || manualPaused;
  const tape = useTapeFeed(symbol, paused, minimumNotionalUsd);
  const liquidations = useLiquidationFeed(symbol, paused, minimumNotionalUsd);
  const tapeMaxNotional = maxVisibleNotional(tape.snapshot.rows);
  const liquidationMaxNotional = maxVisibleNotional(liquidations.snapshot.rows);
  const liquidationSummary = liquidations.snapshot.summary;
  const baseAsset = symbol ? getSymbol(symbol).base : "";
  const now = useNow(!!symbol);
  const snapshot = view === "tape" ? tape.snapshot : liquidations.snapshot;
  const status = view === "tape" ? tape.status : liquidations.status;
  const newest = snapshot.newestTimeMs > 0 ? snapshot.newestTimeMs : null;
  const age = newest == null ? null : Math.max(0, now - newest);
  const ageLabel =
    status === "live"
      ? age == null
        ? view === "liquidations" ? "no events yet" : "waiting"
        : formatAge(age)
      : status === "connecting" ? "waiting" : "no live data";

  const resume = () => {
    setHoverPaused(false);
    setScrollPaused(false);
    setManualPaused(false);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--app-panel)]">
      <div className="flex min-h-[28px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1">
        <Activity size={13} className="shrink-0 text-(--app-muted)" />
        <div role="group" aria-label="Order-flow view" className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-testid="tape-view-tab"
            aria-pressed={view === "tape"}
            onClick={() => setView("tape")}
            className="rounded-[4px] px-1.5 py-[2px] text-[11px] font-semibold"
            style={{
              background: view === "tape" ? "var(--app-hover)" : "transparent",
              color: view === "tape" ? "var(--app-text)" : "var(--app-muted)",
            }}
          >
            Tape
          </button>
          <button
            type="button"
            data-testid="liquidations-view-tab"
            aria-pressed={view === "liquidations"}
            onClick={() => setView("liquidations")}
            className="rounded-[4px] px-1.5 py-[2px] text-[11px] font-semibold"
            style={{
              background: view === "liquidations" ? "var(--app-hover)" : "transparent",
              color: view === "liquidations" ? "var(--app-text)" : "var(--app-muted)",
            }}
          >
            Liquidations
          </button>
        </div>
        <span
          className="inline-flex shrink-0 items-center rounded-[4px] bg-(--app-hover) px-1.5 py-[1px] text-[11px] text-(--app-text)"
          data-testid="tape-symbol"
        >
          {symbol ? formatTicker(symbol) : "—"}
        </span>
        <span
          role="status"
          data-testid="tape-status"
          data-status={status}
          className="shrink-0 text-[11px] font-semibold"
          style={{ color: statusColor(status) }}
        >
          {STATUS_LABEL[status]}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2 text-[11px] text-(--app-muted)">
          {paused ? (
            <button
              type="button"
              onClick={resume}
              title="Resume the tape"
              aria-pressed="true"
              className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-[1px] text-(--app-text) hover:bg-(--app-hover)"
            >
              <Play size={11} /> Paused
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setManualPaused(true)}
              title="Pause the tape"
              aria-pressed="false"
              className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-[1px] hover:bg-(--app-hover) hover:text-(--app-text)"
            >
              <Pause size={11} /> Pause
            </button>
          )}
          <span data-testid="tape-age" title="Age of the newest print">
            {ageLabel}
          </span>
        </span>
      </div>

      <div className="flex h-[28px] shrink-0 items-center gap-2 border-t border-(--app-border) px-2">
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
            <option key={filter.value} value={filter.value}>{filter.label}</option>
          ))}
        </select>
        <span className="ml-auto text-[10px] text-(--app-muted)">Show size in</span>
        <select
          aria-label="Trade size display unit"
          data-testid="tape-size-unit"
          value={sizeUnit}
          onChange={(event) => setSizeUnit(event.target.value as SizeUnit)}
          className="h-[21px] rounded border px-1 text-[10px] text-(--app-text)"
          style={{ borderColor: "var(--app-border)", background: "var(--app-bg)" }}
        >
          <option value="usd">USD</option>
          <option value="base">{baseAsset || "Base"}</option>
        </select>
      </div>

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
            <div className="sticky top-0 z-10 grid grid-cols-[58px_minmax(0,1fr)_64px_44px] items-center gap-1 border-b border-(--app-border) bg-(--app-panel) px-2 py-1 text-[9px] font-semibold uppercase tracking-wide text-(--app-muted)">
              <span>Time</span>
              <span>Price</span>
              <span className="text-right">{sizeUnit === "usd" ? "Size USD" : `Size ${baseAsset}`}</span>
              <span className="text-right">Side</span>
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
                />
              ))
            )}
          </>
        ) : (
          <>
            {symbol && liquidationSummary ? (
              <div
                data-testid="liquidation-summary"
                role="group"
                aria-label="Liquidation notional by time window; an asterisk marks a window that is still filling"
                title={`Observed totals tracked since ${formatUtcMinute(liquidations.snapshot.trackingStartedAt)} UTC`}
                className="shrink-0 border-b border-(--app-border)"
              >
                <div className="grid grid-cols-[repeat(auto-fit,minmax(64px,1fr))] gap-px bg-(--app-border)">
                  {LIQUIDATION_SUMMARY_WINDOWS.map(({ key, label }) => {
                    const total = liquidationSummary[key];
                    return (
                      <div
                        key={key}
                        data-testid={`liquidation-summary-${key}`}
                        title={`${label} observed liquidation notional${total.filling ? " — window still filling" : ""}`}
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
                />
              ))
            )}
          </>
        )}
      </div>
    </div>
  );
}
