"use client";

/**
 * Dot marker on the chart for the selected order-flow entry. The inspection
 * card itself lives in the order-flow panel (see OrderflowInspectionCard); the
 * chart only marks the candle time and price where the entry occurred.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getLinkedInspection, subscribeLinkedInspection } from "@/lib/orderflow/linked-inspection";
import { getChart } from "@/lib/chart-registry";
import type { ChartPaneState } from "@/types";

type ChartPoint = { x: number; y: number };

function useChartPoint(
  paneId: string,
  timeMs: number | null,
  price: number | null,
  markerRef: React.RefObject<HTMLSpanElement | null>,
): ChartPoint | null {
  const [point, setPoint] = useState<ChartPoint | null>(null);

  useEffect(() => {
    if (timeMs == null || price == null) {
      setPoint(null);
      return;
    }
    let raf = 0;
    let initialPoint: ChartPoint | null = null;
    const update = () => {
      const handle = getChart(paneId);
      const width = handle?.el.clientWidth ?? 0;
      const height = handle?.el.clientHeight ?? 0;
      const x = handle?.renderer.timeToBarPixelX(timeMs) ?? handle?.renderer.timeToPixelX(timeMs) ?? null;
      const rawY = handle?.renderer.priceToPixelY(price) ?? null;
      const y = rawY == null ? null : Math.max(10, Math.min(height - 10, rawY));
      const next =
        width > 0 && height > 0 && x != null && y != null && x >= 0 && x <= width && Number.isFinite(y)
          ? { x, y }
          : null;

      if (!next) {
        if (markerRef.current) markerRef.current.style.visibility = "hidden";
        return;
      }
      if (!initialPoint) {
        initialPoint = next;
        setPoint(next);
      }
      if (markerRef.current) {
        markerRef.current.style.visibility = "visible";
        markerRef.current.style.left = `${next.x}px`;
        markerRef.current.style.top = `${next.y}px`;
      }
    };

    const handle = getChart(paneId);
    const scheduleUpdate = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    };
    const unsubscribe = handle?.renderer.onViewportChange(scheduleUpdate);
    const resizeObserver = handle ? new ResizeObserver(scheduleUpdate) : null;
    if (handle) resizeObserver?.observe(handle.el);
    update();
    return () => {
      cancelAnimationFrame(raf);
      unsubscribe?.();
      resizeObserver?.disconnect();
    };
  }, [paneId, timeMs, price, markerRef]);

  return point;
}

export function OrderflowSelectionMarker({ pane }: { pane: ChartPaneState }) {
  const selection = useSyncExternalStore(
    subscribeLinkedInspection,
    getLinkedInspection,
    getLinkedInspection,
  );
  const markerRef = useRef<HTMLSpanElement>(null);
  const isForThisPane = selection?.paneId === pane.id && selection.symbol === pane.symbol;
  const point = useChartPoint(
    pane.id,
    isForThisPane ? selection.timeMs : null,
    isForThisPane ? selection.price : null,
    markerRef,
  );

  if (!isForThisPane || !selection || !point) return null;

  const color =
    selection.side === "buy" || selection.side === "long"
      ? "var(--app-up)"
      : selection.side === "sell" || selection.side === "short"
        ? "var(--app-down)"
        : "var(--app-accent)";

  return (
    <div data-orderflow-selection-marker className="pointer-events-none absolute inset-0 z-[60]">
      <span
        ref={markerRef}
        aria-hidden="true"
        className="absolute z-[60] grid h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border bg-(--app-elevated)"
        style={{ left: point.x, top: point.y, borderColor: color }}
      >
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
      </span>
    </div>
  );
}
