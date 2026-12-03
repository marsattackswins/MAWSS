"use client";

/**
 * Delta / CVD chart footer — display only.
 *
 * The per-bar delta of the ACTIVE pane's timeframe and the cumulative delta
 * since the panel opened. It shows only while the order-flow tape is open (one
 * order-flow switch), so a closed app runs no socket and no timer.
 *
 * Provenance is always explicit: a forming bar that was merged with REST
 * aggregate trades reads "backfilled", one that could not be reads "since
 * connect" — a partial bar is never presented as complete. The status pill
 * says "Stale" when the stream stopped delivering, so old numbers never read
 * as live.
 */
import { useAppStore } from "@/lib/store";
import { formatSignedQty } from "@/lib/orderflow/format";
import { useDeltaFeed } from "@/lib/orderflow/use-orderflow";
import type { OrderflowStatus } from "@/lib/orderflow/streams";

function statusColor(status: OrderflowStatus): string {
  if (status === "live") return "var(--app-up)";
  if (status === "stale") return "#f0b90b";
  return "var(--app-muted)";
}

const STATUS_LABEL: Record<OrderflowStatus, string> = {
  idle: "Idle",
  connecting: "Connecting",
  live: "Live",
  stale: "Stale",
};

export function OrderflowFooter() {
  // One switch for the whole order-flow view: its dock panel. Unmounted while
  // closed means no subscription exists at all.
  const visible = useAppStore((s) => s.rightOpen && s.rightPanelOpen && s.rightDock === "tape");
  if (!visible) return null;
  return <OrderflowFooterBody />;
}

function OrderflowFooterBody() {
  const pane = useAppStore((s) => s.panes.find((p) => p.id === s.activePaneId));
  const symbol = pane?.symbol ?? "";
  const timeframe = pane?.timeframe ?? "1D";
  const { snapshot, status } = useDeltaFeed(symbol, timeframe);
  if (!pane) return null;

  const bar = snapshot.bar;
  const delta = bar?.delta ?? 0;
  const provenance = snapshot.cvdSince === "backfill" ? "backfilled" : "since connect";

  return (
    <div
      data-testid="orderflow-footer"
      className="flex h-[22px] shrink-0 items-center gap-2.5 border-t px-2 text-[11px] tabular-nums"
      style={{ borderColor: "var(--app-border)", background: "var(--app-panel)" }}
    >
      <span className="font-semibold text-(--app-text)">Delta</span>
      <span className="text-(--app-muted)" data-testid="orderflow-timeframe">
        {timeframe}
      </span>
      {bar ? (
        <>
          <span
            data-testid="orderflow-bar-delta"
            className="font-medium"
            style={{ color: delta >= 0 ? "var(--app-up)" : "var(--app-down)" }}
            title={`Bar delta for ${symbol} ${timeframe}`}
          >
            {formatSignedQty(delta)}
          </span>
          <span className="text-(--app-border)">|</span>
          <span className="text-(--app-muted)">CVD</span>
          <span
            data-testid="orderflow-cvd"
            style={{ color: snapshot.cvd >= 0 ? "var(--app-up)" : "var(--app-down)" }}
            title={`Cumulative delta ${provenance}`}
          >
            {formatSignedQty(snapshot.cvd)}
          </span>
          <span className="text-(--app-meta)" data-testid="orderflow-provenance">
            {provenance}
          </span>
        </>
      ) : (
        <span className="text-(--app-muted)">
          {status === "connecting" ? "Loading delta…" : "No delta yet"}
        </span>
      )}
      <span className="ml-auto flex items-center gap-1.5">
        <span
          role="status"
          data-testid="orderflow-status"
          data-status={status}
          className="font-semibold"
          style={{ color: statusColor(status) }}
        >
          {STATUS_LABEL[status]}
        </span>
      </span>
    </div>
  );
}
