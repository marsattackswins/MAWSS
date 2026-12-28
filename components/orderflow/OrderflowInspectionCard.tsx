"use client";

/**
 * Order-flow inspection card.
 *
 * Renders over the Tape / Liquidations / DOM panel (never over the chart),
 * pegged to the pointer. One card instance stays mounted: it fades in and out
 * and eases toward the pointer instead of remounting for each row. Its position
 * is clamped to the panel with a margin, and it flips sides near an edge, so it
 * is always fully visible. It ignores the pointer so hover reaches the rows.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatPrice } from "@/lib/maws/feed";
import { formatTradeClock, formatTradeQty, formatVolumeTotal } from "@/lib/orderflow/format";
import {
  getLinkedInspection,
  subscribeLinkedInspection,
} from "@/lib/orderflow/linked-inspection";
import { useAppStore } from "@/lib/store";

const CARD_WIDTH = 148;
const EDGE_MARGIN = 8;
const CURSOR_GAP = 14;
const FADE_MS = 140;

function CardRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2 leading-[var(--app-lh-13)]">
      <span className="shrink-0 text-(--app-muted)">{label}</span>
      <span className="min-w-0 truncate text-right tabular-nums text-(--app-text)">{value}</span>
    </div>
  );
}

function signedUsd(value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${formatVolumeTotal(Math.abs(value))}`;
}

function usdOrDash(value: number | undefined): string {
  return value ? `$${formatVolumeTotal(value)}` : "—";
}

export function OrderflowInspectionCard({
  paneId,
  symbol,
  scope,
}: {
  paneId: string;
  symbol: string;
  /** "dom" shows only DOM selections; "rows" shows tape and liquidation selections. */
  scope: "dom" | "rows";
}) {
  const selection = useSyncExternalStore(
    subscribeLinkedInspection,
    getLinkedInspection,
    getLinkedInspection,
  );
  const timezone = useAppStore((s) => s.chartSettings.timezone);
  const hostRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const currentRef = useRef({ x: EDGE_MARGIN, y: EDGE_MARGIN });
  const snapRef = useRef(true);
  const shownRef = useRef(false);
  const hideTimerRef = useRef<number | null>(null);
  const [displayed, setDisplayed] = useState<typeof selection>(null);
  const [visible, setVisible] = useState(false);

  const active =
    selection &&
    selection.paneId === paneId &&
    selection.symbol === symbol &&
    (scope === "dom" ? selection.source === "dom" : selection.source !== "dom")
      ? selection
      : null;

  // Keep the card mounted across hide: fade out, then clear the content.
  useEffect(() => {
    if (active) {
      if (hideTimerRef.current != null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      if (!shownRef.current) {
        shownRef.current = true;
        snapRef.current = true;
      }
      setDisplayed(active);
      setVisible(true);
      return;
    }
    shownRef.current = false;
    setVisible(false);
    if (hideTimerRef.current != null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setDisplayed(null);
    }, FADE_MS);
  }, [active]);

  useEffect(
    () => () => {
      if (hideTimerRef.current != null) window.clearTimeout(hideTimerRef.current);
    },
    [],
  );

  // Pointer position relative to the panel.
  useEffect(() => {
    const host = hostRef.current;
    const panel = host?.parentElement;
    if (!host || !panel) return;
    const onMove = (event: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      pointerRef.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    panel.addEventListener("pointermove", onMove);
    return () => panel.removeEventListener("pointermove", onMove);
  }, []);

  // Ease the card toward the clamped pointer position, written straight to the
  // DOM so a moving pointer never re-renders React.
  useEffect(() => {
    const reduceMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const ease = reduceMotion ? 1 : 0.22;
    let raf = 0;
    const step = () => {
      raf = requestAnimationFrame(step);
      const host = hostRef.current;
      const card = cardRef.current;
      if (!host || !card || !shownRef.current) return;
      const width = host.clientWidth;
      const height = host.clientHeight;
      if (width <= 0 || height <= 0) return;
      const cardWidth = card.offsetWidth || CARD_WIDTH;
      const cardHeight = card.offsetHeight || 90;
      const pointer = pointerRef.current ?? { x: width / 2, y: height / 2 };
      const maxX = Math.max(EDGE_MARGIN, width - cardWidth - EDGE_MARGIN);
      const maxY = Math.max(EDGE_MARGIN, height - cardHeight - EDGE_MARGIN);
      let targetX = pointer.x + CURSOR_GAP;
      if (targetX + cardWidth > width - EDGE_MARGIN) targetX = pointer.x - cardWidth - CURSOR_GAP;
      let targetY = pointer.y + CURSOR_GAP;
      if (targetY + cardHeight > height - EDGE_MARGIN) targetY = pointer.y - cardHeight - CURSOR_GAP;
      targetX = Math.max(EDGE_MARGIN, Math.min(maxX, targetX));
      targetY = Math.max(EDGE_MARGIN, Math.min(maxY, targetY));

      const current = currentRef.current;
      if (snapRef.current) {
        current.x = targetX;
        current.y = targetY;
        snapRef.current = false;
      } else {
        current.x += (targetX - current.x) * ease;
        current.y += (targetY - current.y) * ease;
      }
      card.style.transform = `translate3d(${current.x.toFixed(2)}px, ${current.y.toFixed(2)}px, 0)`;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, []);

  const item = displayed;
  const isUp = item?.side === "buy" || item?.side === "long";
  const isDown = item?.side === "sell" || item?.side === "short";
  const color = isUp ? "var(--app-up)" : isDown ? "var(--app-down)" : "var(--app-accent)";
  const badge = item?.source === "trade" ? "T" : item?.source === "liquidation" ? "L" : "D";
  const sideLabel = item?.side === "price" ? "BOOK" : item?.side.toUpperCase() ?? "";
  const headline = item
    ? item.source === "dom"
      ? `BOOK ${formatPrice(item.symbol, item.price)}`
      : item.quantity != null
        ? `${sideLabel} ${formatTradeQty(item.quantity)} ${item.unit ?? ""}`.trim()
        : sideLabel
    : "";
  const tag = item?.isPoc ? "POC" : item?.big ? "BIG" : null;
  const domRows: Array<{ label: string; value: React.ReactNode }> = [];
  if (item?.source === "dom") {
    if (item.bidUsd) domRows.push({ label: "Bid", value: `$${formatVolumeTotal(item.bidUsd)}` });
    if (item.askUsd) domRows.push({ label: "Ask", value: `$${formatVolumeTotal(item.askUsd)}` });
    if (item.soldUsd) domRows.push({ label: "Sold", value: `$${formatVolumeTotal(item.soldUsd)}` });
    if (item.boughtUsd) domRows.push({ label: "Bought", value: `$${formatVolumeTotal(item.boughtUsd)}` });
    if (item.volumeUsd) domRows.push({ label: "Traded", value: `$${formatVolumeTotal(item.volumeUsd)}` });
    const delta = (item.boughtUsd ?? 0) - (item.soldUsd ?? 0);
    if (delta !== 0) domRows.push({ label: "Delta", value: signedUsd(delta) });
    if (item.pullStackUsd) domRows.push({ label: "Pull/Stack", value: signedUsd(item.pullStackUsd) });
  }

  return (
    <div
      ref={hostRef}
      data-orderflow-card-host
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
    >
      {item && (
        <div
          ref={cardRef}
          data-orderflow-card
          data-visible={visible ? "true" : "false"}
          className="absolute top-0 left-0 flex flex-col gap-[1px] overflow-hidden rounded-[3px] border border-(--app-border) bg-(--app-menu) px-1.5 py-1 text-[length:var(--app-fs-10)] leading-[var(--app-lh-13)] text-(--app-text) shadow-(--app-shadow-menu) will-change-transform"
          style={{
            width: `min(${CARD_WIDTH}px, calc(100% - ${EDGE_MARGIN * 2}px))`,
            opacity: visible ? 1 : 0,
            transition: `opacity ${FADE_MS}ms ease`,
          }}
        >
          <div className="mb-[3px] flex items-center gap-1">
            <span
              className="grid h-[13px] w-[13px] shrink-0 place-items-center rounded-[2px] text-[length:var(--app-fs-8)] font-bold leading-none"
              style={{ background: color, color: "var(--app-bg)" }}
            >
              {badge}
            </span>
            <span className="min-w-0 flex-1 truncate font-semibold" style={{ color }}>
              {headline}
            </span>
            {tag && (
              <span className="shrink-0 text-[length:var(--app-fs-8)] font-bold uppercase tracking-wide text-(--app-meta)">
                {tag}
              </span>
            )}
          </div>
          {item.source === "dom" ? (
            domRows.length > 0 ? (
              domRows.map((row) => <CardRow key={row.label} label={row.label} value={row.value} />)
            ) : (
              <div className="leading-[var(--app-lh-13)] text-(--app-meta)">No depth or trades here</div>
            )
          ) : (
            <>
              <CardRow label="Price" value={formatPrice(item.symbol, item.price)} />
              {item.quantity != null && item.unit && (
                <CardRow label="Size" value={`${formatTradeQty(item.quantity)} ${item.unit}`} />
              )}
              <CardRow label="Value" value={usdOrDash(item.notionalUsd)} />
              <CardRow label="Time" value={formatTradeClock(item.timeMs, timezone)} />
            </>
          )}
        </div>
      )}
    </div>
  );
}
