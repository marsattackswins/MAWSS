"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { X } from "lucide-react";
import { formatPrice } from "@/lib/maws/feed";
import { formatTradeClock, formatTradeQty, formatVolumeTotal } from "@/lib/orderflow/format";
import {
  getLinkedInspection,
  setLinkedInspection,
  subscribeLinkedInspection,
} from "@/lib/orderflow/linked-inspection";
import { getChart } from "@/lib/chart-registry";
import { useAppStore } from "@/lib/store";
import type { ChartPaneState } from "@/types";

type ChartPoint = { x: number; y: number; width: number; height: number; priceEdge: "above" | "below" | null };
const MARKER_CARD_WIDTH = 264;
const MARKER_CARD_HEIGHT = 180;

function useChartPoint(
  paneId: string,
  timeMs: number | null,
  price: number | null,
  markerRef: React.RefObject<HTMLSpanElement | null>,
  connectorRef: React.RefObject<HTMLSpanElement | null>,
  cardRef: React.RefObject<HTMLDivElement | null>,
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
      const x = timeMs == null ? null : handle?.renderer.timeToBarPixelX(timeMs) ?? handle?.renderer.timeToPixelX(timeMs) ?? null;
      const rawY = price == null ? null : handle?.renderer.priceToPixelY(price) ?? null;
      const y = rawY == null ? null : Math.max(10, Math.min(height - 10, rawY));
      const next =
        width > 0 && height > 0 && x != null && y != null && x >= 0 && x <= width && Number.isFinite(y)
          ? { x, y, width, height, priceEdge: rawY != null && rawY < 0 ? "above" as const : rawY != null && rawY > height ? "below" as const : null }
          : null;

      if (!next) {
        if (markerRef.current) markerRef.current.style.visibility = "hidden";
        if (connectorRef.current) connectorRef.current.style.visibility = "hidden";
        if (cardRef.current) cardRef.current.style.visibility = "hidden";
        return;
      }
      if (!initialPoint) {
        initialPoint = next;
        setPoint(next);
        // Let React mount the card first, then use its measured height for an
        // accurate vertical clamp and connector endpoint.
        raf = requestAnimationFrame(update);
      }
      // Move the marker, connector and card in place during chart motion. React only renders when
      // the selection changes, avoiding a component render on every pan frame.
      const cardHeight = cardRef.current?.offsetHeight ?? MARKER_CARD_HEIGHT;
      const cardTop = Math.max(8, Math.min(next.height - cardHeight - 8, next.y - cardHeight / 2));
      const cardLeft = next.x + 22;
      const connectorDx = cardLeft - (next.x + 8);
      const connectorDy = cardTop + cardHeight / 2 - next.y;
      if (markerRef.current) {
        markerRef.current.style.visibility = "visible";
        markerRef.current.style.left = `${next.x}px`;
        markerRef.current.style.top = `${next.y}px`;
      }
      if (connectorRef.current) {
        connectorRef.current.style.visibility = "visible";
        connectorRef.current.style.left = `${next.x + 8}px`;
        connectorRef.current.style.top = `${next.y}px`;
        connectorRef.current.style.width = `${Math.hypot(connectorDx, connectorDy)}px`;
        connectorRef.current.style.transform = `rotate(${Math.atan2(connectorDy, connectorDx)}rad)`;
      }
      if (cardRef.current) {
        cardRef.current.style.visibility = "visible";
        cardRef.current.style.left = `${cardLeft}px`;
        cardRef.current.style.top = `${cardTop}px`;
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
  }, [paneId, timeMs, price, markerRef, connectorRef, cardRef]);

  return point;
}

export function OrderflowSelectionMarker({ pane }: { pane: ChartPaneState }) {
  const selection = useSyncExternalStore(
    subscribeLinkedInspection,
    getLinkedInspection,
    getLinkedInspection,
  );
  const timezone = useAppStore((s) => s.chartSettings.timezone);
  const revealedSelection = useRef<string | null>(null);
  const markerRef = useRef<HTMLSpanElement>(null);
  const connectorRef = useRef<HTMLSpanElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const isForThisPane = selection?.paneId === pane.id && selection.symbol === pane.symbol;
  const point = useChartPoint(
    pane.id,
    isForThisPane ? selection.timeMs : null,
    isForThisPane ? selection.price : null,
    markerRef,
    connectorRef,
    cardRef,
  );

  const selectionKey = isForThisPane && selection
    ? `${selection.source}:${selection.id}:${selection.timeMs}`
    : null;

  useEffect(() => {
    if (!selectionKey || !selection) {
      if (!selectionKey) revealedSelection.current = null;
      return;
    }
    if (revealedSelection.current === selectionKey) return;
    revealedSelection.current = selectionKey;
    const handle = getChart(pane.id);
    const width = handle?.el.clientWidth ?? 0;
    const x = handle?.renderer.timeToBarPixelX(selection.timeMs) ?? handle?.renderer.timeToPixelX(selection.timeMs) ?? null;
    if (!handle || width <= MARKER_CARD_WIDTH + 40 || x == null) return;

    const minX = 18;
    const maxX = width - MARKER_CARD_WIDTH - 22 - 16;
    const targetX = x < minX ? Math.max(minX, width * 0.46) : x > maxX ? maxX : x;
    const panFraction = (x - targetX) / width;
    if (Math.abs(panFraction) > 0.002) handle.vela.panBy(panFraction);
  }, [pane.id, selection, selectionKey]);

  if (!isForThisPane || !selection || !point) return null;

  const color =
    selection.side === "buy" || selection.side === "long"
      ? "var(--app-up)"
      : selection.side === "sell" || selection.side === "short"
        ? "var(--app-down)"
        : "var(--app-accent)";
  const sourceLabel =
    selection.source === "trade"
      ? "TAPE"
      : selection.source === "liquidation"
        ? "LIQUIDATION"
        : "ORDER BOOK";
  const sideLabel =
    selection.side === "price" ? "PRICE LEVEL" : selection.side.toUpperCase();
  const cardLeft = point.x + 22;
  const cardTop = Math.max(8, Math.min(point.height - MARKER_CARD_HEIGHT - 8, point.y - MARKER_CARD_HEIGHT / 2));
  const depthDetails = selection.source === "dom";
  const primaryValue = depthDetails
    ? [selection.bidUsd, selection.askUsd].filter((v): v is number => typeof v === "number" && v > 0).length > 0
    : typeof selection.quantity === "number";

  const clear = () => {
    setLinkedInspection(null);
  };

  return (
    <div data-orderflow-selection-marker role="status" aria-label={`${sourceLabel}, ${sideLabel}, ${formatPrice(selection.symbol, selection.price)}, ${formatTradeClock(selection.timeMs, timezone)}`} className="pointer-events-none absolute inset-0 z-[60]">
      <span
        ref={connectorRef}
        aria-hidden="true"
        className="absolute z-[59] h-px origin-left bg-(--app-text) opacity-60"
        style={{ left: point.x + 8, top: point.y, width: 14, transform: "rotate(0rad)" }}
      />
      <span
        ref={markerRef}
        aria-hidden="true"
        className="absolute z-[60] grid h-5 w-5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-white/90 bg-black/80"
        style={{ left: point.x, top: point.y, boxShadow: `0 0 0 3px color-mix(in srgb, ${color} 30%, transparent), 0 0 16px color-mix(in srgb, ${color} 75%, transparent)` }}
      >
        <span className="h-2 w-2 rounded-full" style={{ background: color, boxShadow: `0 0 8px ${color}` }} />
      </span>
      <div
        ref={cardRef}
        className="pointer-events-auto absolute flex min-w-[230px] flex-col overflow-hidden rounded-xl border bg-(--app-panel) shadow-2xl ring-1 ring-white/5"
        style={{ left: cardLeft, top: cardTop, width: MARKER_CARD_WIDTH, borderColor: `color-mix(in srgb, ${color} 62%, var(--app-border))`, boxShadow: `0 12px 34px #000b, 0 0 24px color-mix(in srgb, ${color} 12%, transparent)`, backdropFilter: "blur(14px)" }}
      >
        <div className="flex items-center gap-1.5 border-b border-(--app-border) px-3 py-2">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: color, boxShadow: `0 0 8px ${color}` }} />
          <span className="text-[9px] font-bold tracking-[0.12em] text-(--app-muted)">{sourceLabel}</span>
          <span className="rounded px-1.5 py-0.5 text-[9px] font-bold tracking-wide" style={{ color, background: `color-mix(in srgb, ${color} 13%, transparent)` }}>{sideLabel}</span>
          <button
            type="button"
            aria-label="Clear selected order-flow marker"
            title="Clear selected marker"
            className="ml-auto flex h-5 w-5 items-center justify-center rounded text-(--app-muted) transition-colors hover:bg-(--app-hover) hover:text-(--app-text)"
            onClick={(event) => {
              event.stopPropagation();
              clear();
            }}
          >
            <X size={12} />
          </button>
        </div>
        <div className="px-3 pb-2.5 pt-2">
          <div className="flex items-end justify-between gap-2">
            <span className="text-[19px] font-semibold leading-6 tabular-nums tracking-tight text-(--app-text)">
              {formatPrice(selection.symbol, selection.price)}
            </span>
            <span className="pb-0.5 text-[9px] font-medium uppercase tracking-wide text-(--app-muted)">
              {depthDetails ? "Level price" : "Fill price"}
            </span>
          </div>
          {point.priceEdge && (
            <div className="mt-1 text-[9px] font-medium text-(--app-meta)">
              Price is {point.priceEdge} the current chart view
            </div>
          )}
          <div className="mt-2 grid grid-cols-2 gap-1.5">
            {depthDetails ? (
              <>
                <div className="rounded-md bg-(--app-hover)/65 px-2 py-1.5">
                  <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-(--app-muted)">Bid depth</div>
                  <div className="mt-0.5 text-[11px] font-semibold tabular-nums text-(--app-up)">{selection.bidUsd ? `$${formatVolumeTotal(selection.bidUsd)}` : "—"}</div>
                </div>
                <div className="rounded-md bg-(--app-hover)/65 px-2 py-1.5">
                  <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-(--app-muted)">Ask depth</div>
                  <div className="mt-0.5 text-[11px] font-semibold tabular-nums text-(--app-down)">{selection.askUsd ? `$${formatVolumeTotal(selection.askUsd)}` : "—"}</div>
                </div>
              </>
            ) : (
              <>
                <div className="rounded-md bg-(--app-hover)/65 px-2 py-1.5">
                  <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-(--app-muted)">Size</div>
                  <div className="mt-0.5 truncate text-[11px] font-semibold tabular-nums text-(--app-text)">{selection.quantity != null ? `${formatTradeQty(selection.quantity)} ${selection.unit ?? ""}` : "—"}</div>
                </div>
                <div className="rounded-md bg-(--app-hover)/65 px-2 py-1.5">
                  <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-(--app-muted)">Notional</div>
                  <div className="mt-0.5 text-[11px] font-semibold tabular-nums text-(--app-text)">{selection.notionalUsd != null ? `$${formatVolumeTotal(selection.notionalUsd)}` : "—"}</div>
                </div>
              </>
            )}
          </div>
          {depthDetails && (
            <div className="mt-1.5 flex items-center justify-between rounded-md bg-(--app-hover)/65 px-2 py-1.5 text-[9px]">
              <span className="font-semibold uppercase tracking-[0.08em] text-(--app-muted)">Traded here</span>
              <span className="font-semibold tabular-nums text-(--app-text)">{selection.volumeUsd ? `$${formatVolumeTotal(selection.volumeUsd)}` : "No recent trades"}</span>
            </div>
          )}
          {!primaryValue && depthDetails && <div className="mt-1 text-[9px] text-(--app-muted)">{selection.detail}</div>}
          <div className="mt-2 flex items-center justify-between border-t border-(--app-border) pt-1.5 text-[9px] tabular-nums text-(--app-muted)">
            <span>{formatTradeClock(selection.timeMs, timezone)}</span>
            <span className="font-medium text-(--app-muted)">{pane.symbol}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
