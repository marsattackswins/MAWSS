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
import { formatTicker } from "@/lib/maws/universe";
import { useAppStore } from "@/lib/store";
import {
  formatAge,
  formatSignedQty,
  formatTradeClock,
  formatTradeQty,
  formatVolumeTotal,
} from "@/lib/orderflow/format";
import { useTapeFeed } from "@/lib/orderflow/use-orderflow";
import type { OrderflowStatus } from "@/lib/orderflow/streams";
import type { TapeRow } from "@/lib/orderflow/tape-model";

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

function TapeRowView({
  row,
  symbol,
  timezone,
}: {
  row: TapeRow;
  symbol: string;
  timezone: string;
}) {
  return (
    <div
      data-side={row.side}
      data-big={row.big ? "true" : undefined}
      title={row.big ? "Big print: above the rolling 95th percentile" : undefined}
      className="grid grid-cols-[58px_minmax(0,1fr)_64px_44px] items-center gap-1 border-t border-(--app-border) px-2 py-[2px] text-[11px] tabular-nums first:border-t-0"
    >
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
      <span className="text-right text-(--app-text)">{formatTradeQty(row.qty)}</span>
      <span className="text-right font-medium" style={{ color: sideColor(row.side) }}>
        {row.side === "buy" ? "Buy" : "Sell"}
      </span>
    </div>
  );
}

function TotalsLine({
  label,
  buyQty,
  sellQty,
  delta,
}: {
  label: string;
  buyQty: number;
  sellQty: number;
  delta: number;
}) {
  return (
    <div className="flex items-center justify-between gap-2 text-[11px] leading-[16px]" data-testid={`tape-totals-${label}`}>
      <span className="w-[24px] shrink-0 text-(--app-muted)">{label}</span>
      <span className="flex min-w-0 items-center gap-2 tabular-nums">
        <span style={{ color: "var(--app-up)" }}>Buy {formatVolumeTotal(buyQty)}</span>
        <span style={{ color: "var(--app-down)" }}>Sell {formatVolumeTotal(sellQty)}</span>
        <span
          style={{ color: delta >= 0 ? "var(--app-up)" : "var(--app-down)" }}
          title="Buy taker volume minus sell taker volume"
        >
          Δ {formatSignedQty(delta)}
        </span>
      </span>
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
  const paused = hoverPaused || scrollPaused || manualPaused;
  const { snapshot, status } = useTapeFeed(symbol, paused);
  const now = useNow(!!symbol);
  const newest = snapshot.newestTimeMs > 0 ? snapshot.newestTimeMs : null;
  const age = newest == null ? null : Math.max(0, now - newest);

  const resume = () => {
    setHoverPaused(false);
    setScrollPaused(false);
    setManualPaused(false);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--app-panel)]">
      <div className="flex h-[28px] shrink-0 items-center gap-2 px-2">
        <Activity size={13} className="shrink-0 text-(--app-muted)" />
        <span className="text-[12px] font-semibold text-(--app-text)">Tape</span>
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
            {status === "live" ? formatAge(age) : status === "connecting" ? "waiting" : "no live prints"}
          </span>
        </span>
      </div>

      <div className="shrink-0 border-t border-(--app-border) px-2 py-1">
        <TotalsLine
          label="1m"
          buyQty={snapshot.oneMinute.buyQty}
          sellQty={snapshot.oneMinute.sellQty}
          delta={snapshot.oneMinute.delta}
        />
        <TotalsLine
          label="5m"
          buyQty={snapshot.fiveMinute.buyQty}
          sellQty={snapshot.fiveMinute.sellQty}
          delta={snapshot.fiveMinute.delta}
        />
        <div className="flex items-center gap-1 text-[10px] leading-[16px] text-(--app-meta)">
          <span
            className="inline-block h-[3px] w-[3px] rounded-full bg-(--app-meta)"
            aria-hidden="true"
          />
          {snapshot.bigQty > 0
            ? `Big prints ≥ ${formatTradeQty(snapshot.bigQty)} (rolling 95th percentile)`
            : "Big prints need a few more trades"}
        </div>
      </div>

      <div
        data-testid="tape-rows"
        role="log"
        aria-label={`Tape for ${symbol || "the active chart"}`}
        className="min-h-0 flex-1 overflow-auto"
        onMouseEnter={() => setHoverPaused(true)}
        onMouseLeave={() => {
          setHoverPaused(false);
          setScrollPaused(false);
        }}
        onScroll={() => setScrollPaused(true)}
      >
        {!symbol ? (
          <PanelEmpty text="Open a chart to see its tape." hint="The tape follows the active chart's symbol." />
        ) : snapshot.rows.length === 0 ? (
          status === "connecting" ? (
            <PanelWaiting label="Connecting to the tape" rows={8} className="px-2 py-2" />
          ) : (
            <PanelEmpty
              text="No prints yet."
              hint="Trades appear here as the exchange prints them."
            />
          )
        ) : (
          snapshot.rows.map((row) => (
            <TapeRowView
              key={`${row.id}-${row.timeMs}`}
              row={row}
              symbol={symbol}
              timezone={timezone}
            />
          ))
        )}
      </div>
    </div>
  );
}
