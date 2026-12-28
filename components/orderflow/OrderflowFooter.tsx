"use client";

/**
 * Delta / CVD chart footer — display only.
 *
 * The per-bar delta of the ACTIVE pane's timeframe and the cumulative delta
 * since the panel opened. It shows only while the order-flow tape is open (one
 * order-flow switch), so a closed app runs no socket and no timer.
 *
 * The feed keeps provenance and connection state internally so the displayed
 * strip can stay focused on the two useful readings.
 */
import { useAppStore } from "@/lib/store";
import { formatSignedQty } from "@/lib/orderflow/format";
import { useDeltaFeed } from "@/lib/orderflow/use-orderflow";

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

  return (
    <div
      data-testid="orderflow-footer"
      className="flex h-[22px] shrink-0 items-center gap-2.5 border-t px-2 text-[length:var(--app-fs-11)] tabular-nums"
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
            title="Cumulative delta"
          >
            {formatSignedQty(snapshot.cvd)}
          </span>
        </>
      ) : (
        <span className="text-(--app-muted)">
          {status === "connecting" ? "Loading delta…" : "No delta yet"}
        </span>
      )}
    </div>
  );
}
