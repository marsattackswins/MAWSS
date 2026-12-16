"use client";

/**
 * DOM ladder — read-only depth & order-flow ladder.
 *
 * Combines Binance's routed partial book depth (`<symbol>@depth20@100ms`) with
 * live aggregate trades (`<symbol>@aggTrade`) for the active pane's symbol:
 * BIDS | PRICE | ASKS. Bids sit left of the price and asks right of it, both
 * with depth bars. Traded volume shows as a compact buy/sell bar behind the
 * price, so the row stays simple while the hover card keeps the full details.
 *
 * Centring: the panel renders a fixed slice of the price grid with the spread
 * (best bid) always in the same row of that slice. There is no scroll offset to
 * fight with, so a live frame can never knock the ladder off centre. The wheel
 * and the arrow keys move the slice by whole rows; the "Center" control puts
 * the spread back in the middle and lets the slice follow the market again.
 *
 * Display only: keeps no local execution book and never writes to a socket.
 * Closing the dock unmounts the panel and closes both subscriptions.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Crosshair } from "lucide-react";
import {
  getLinkedInspection,
  setLinkedInspection,
  subscribeLinkedInspection,
} from "@/lib/orderflow/linked-inspection";
import { OrderflowInspectionCard } from "@/components/orderflow/OrderflowInspectionCard";
import { PanelEmpty, PanelWaiting } from "@/components/ui/panel-states";
import { toBinanceSymbol } from "@/lib/market/binance-intervals";
import { getSymbol } from "@/lib/maws/universe";
import { appSymbolForStreams, normalizeAggTradeEvent } from "@/lib/orderflow/agg-trade";
import { normalizeDepthEvent } from "@/lib/orderflow/depth";
import {
  DEFAULT_DEPTH_LEVELS,
  DEFAULT_DEPTH_SPEED,
  depthStreams,
  partialDepthStreamName,
  type DepthStatus,
} from "@/lib/orderflow/depth-stream";
import {
  buildStepOptions,
  DomLadderModel,
  stepDecimals,
  type DomLadderRow,
  type DomLadderSnapshot,
  type DomSizeUnit,
} from "@/lib/orderflow/dom-ladder-model";
import {
  formatDomPrice,
  formatDomSignedSize,
  formatDomSize,
  formatVolumeTotal,
} from "@/lib/orderflow/format";
import { createFrameBatcher } from "@/lib/orderflow/frame-batch";
import { aggTradeStreamName, orderflowStreams } from "@/lib/orderflow/streams";
import { useAppStore } from "@/lib/store";

const ROW_HEIGHT_PX = 19;
/**
 * The depth stream pushes the book every 100 ms and trades arrive in bursts.
 * Painting more often than this only rebuilds the same ladder, so a paint is
 * skipped when it would land too soon after the last one. The update is not
 * lost: the next frame or event paints the newest snapshot.
 */
const PAINT_INTERVAL_MS = 80;
/** Rows moved by one wheel notch or arrow key. */
const SCROLL_ROWS = 3;
/** Never paint a thinner strip: keeps a small level visible next to a big one. */
const MIN_BAR_PX = 2;

const SIZE_FILTERS = [
  { value: 0, label: "All sizes" },
  { value: 1_000, label: "$1K+" },
  { value: 10_000, label: "$10K+" },
  { value: 100_000, label: "$100K+" },
  { value: 250_000, label: "$250K+" },
  { value: 500_000, label: "$500K+" },
  { value: 1_000_000, label: "$1M+" },
] as const;

const GRID_COLS =
  "grid grid-cols-[minmax(72px,1fr)_minmax(88px,1.3fr)_minmax(72px,1fr)]";

/** Width of one bar, as a share of its column. Zero values paint nothing. */
function barPct(value: number, maxValue: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(maxValue) || value <= 0 || maxValue <= 0) {
    return 0;
  }
  return Math.min(100, (value / maxValue) * 100);
}

/** Ready-made bar colours: a repaint never re-parses a tint. */
const BAR_COLOR = {
  bid: "color-mix(in srgb, var(--app-up) 22%, transparent)",
  ask: "color-mix(in srgb, var(--app-down) 22%, transparent)",
  tradeUp: "color-mix(in srgb, var(--app-up) 28%, transparent)",
  tradeDown: "color-mix(in srgb, var(--app-down) 28%, transparent)",
} as const;

/**
 * One bar. `align` is the edge the bar grows away from, so bids grow left from
 * the price column and asks grow right from it: the two sides mirror.
 */
function DepthBar({
  widthPct,
  align,
  color,
}: {
  widthPct: number;
  align: "left" | "right";
  color: string;
}) {
  if (!(widthPct > 0)) return null;
  return (
    <span
      aria-hidden="true"
      data-depth-bar={align}
      className="pointer-events-none absolute inset-y-[2px]"
      style={{
        width: `${widthPct}%`,
        minWidth: MIN_BAR_PX,
        background: color,
        ...(align === "left" ? { left: 0 } : { right: 0 }),
      }}
    />
  );
}

function DomRowView({
  row,
  decimals,
  unit,
  minNotionalUsd,
  maxBookValue,
  maxRowVolume,
  lastPrice,
  step,
  showSpreadLine,
  linkedPrice,
  paneId,
  symbol,
}: {
  row: DomLadderRow;
  decimals: number;
  unit: DomSizeUnit;
  minNotionalUsd: number;
  maxBookValue: number;
  maxRowVolume: number;
  lastPrice: number | null;
  step: number;
  showSpreadLine: boolean;
  linkedPrice: number | null;
  paneId: string;
  symbol: string;
}) {
  const selection = useSyncExternalStore(subscribeLinkedInspection, getLinkedInspection, getLinkedInspection);
  const rowId = row.price.toString();
  const selected = selection?.paneId === paneId && selection.source === "dom" && selection.id === rowId;
  const priceSelection = (timeMs: number, pinned: boolean) => {
    const depthSummary = [
      row.bidUsd > 0 ? `Bid ${formatVolumeTotal(row.bidUsd)} USDT` : null,
      row.askUsd > 0 ? `Ask ${formatVolumeTotal(row.askUsd)} USDT` : null,
    ].filter(Boolean).join(" · ");
    const tradeSummary = row.volumeUsd > 0 ? `Traded ${formatVolumeTotal(row.volumeUsd)} USDT` : "No recent trades";
    return {
      paneId,
      symbol,
      timeMs,
      price: row.price,
      source: "dom" as const,
      id: rowId,
      side: "price" as const,
      detail: `${depthSummary || "No resting depth"} · ${tradeSummary}`,
      bidUsd: row.bidUsd,
      askUsd: row.askUsd,
      volumeUsd: row.volumeUsd,
      soldUsd: row.soldUsd,
      boughtUsd: row.boughtUsd,
      pullStackUsd: row.pullStackUsd,
      isPoc: row.isPoc || undefined,
      pinned,
    };
  };
  const hoverPrice = () => {
    if (selected) return;
    setLinkedInspection(priceSelection(Date.now(), false));
  };
  const leavePrice = () => {
    const current = getLinkedInspection();
    if (current?.paneId === paneId && current.source === "dom" && current.id === rowId && !current.pinned) {
      setLinkedInspection(null);
    }
  };
  const selectPrice = () => {
    if (selected && selection?.pinned) {
      setLinkedInspection(null);
      return;
    }
    setLinkedInspection(priceSelection(Date.now(), true));
  };
  const bidVal = unit === "usd" ? row.bidUsd : row.bidQty;
  const askVal = unit === "usd" ? row.askUsd : row.askQty;
  const soldVal = unit === "usd" ? row.soldUsd : row.soldQty;
  const boughtVal = unit === "usd" ? row.boughtUsd : row.boughtQty;
  const volVal = unit === "usd" ? row.volumeUsd : row.volumeQty;

  const showBid = row.bidQty > 0 && row.bidUsd >= minNotionalUsd;
  const showAsk = row.askQty > 0 && row.askUsd >= minNotionalUsd;

  const volPct = barPct(volVal, maxRowVolume);
  const soldShare = volVal > 0 ? (soldVal / volVal) * 100 : 0;
  const boughtShare = volVal > 0 ? (boughtVal / volVal) * 100 : 0;

  const bidPct = showBid ? barPct(bidVal, maxBookValue) : 0;
  const askPct = showAsk ? barPct(askVal, maxBookValue) : 0;

  const isAskRow = row.askQty > 0;
  const isBidRow = !isAskRow && row.bidQty > 0;
  const isLastPrice = lastPrice != null && Math.abs(row.price - lastPrice) <= step / 2;
  const isLinkedPrice = linkedPrice != null && Math.abs(row.price - linkedPrice) <= step / 2;

  const priceColor =
    row.side === "ask"
      ? "var(--app-down)"
      : row.side === "bid"
        ? "var(--app-up)"
        : "var(--app-muted)";

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Inspect DOM price ${row.price}`}
      aria-pressed={selected}
      onMouseEnter={hoverPrice}
      onMouseLeave={leavePrice}
      onClick={selectPrice}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectPrice();
        }
      }}
      className={`${GRID_COLS} relative h-[19px] shrink-0 cursor-pointer items-center text-[11px] leading-[19px] tabular-nums hover:bg-(--app-hover)${isLinkedPrice || selected ? " bg-(--app-hover)" : ""}`}
      style={
        showSpreadLine && row.isBestBid
          ? { borderTop: "1px solid color-mix(in srgb, var(--app-text) 72%, var(--app-border))" }
          : undefined
      }
      data-testid={isAskRow ? "dom-ask-row" : isBidRow ? "dom-bid-row" : undefined}
      data-side={isAskRow ? "ask" : isBidRow ? "bid" : row.side}
      data-price={row.price}
      data-last-price={isLastPrice ? "true" : undefined}
      data-linked-price={isLinkedPrice ? "true" : undefined}
      data-linked-selection={selected ? "true" : undefined}
      aria-current={isLinkedPrice ? "true" : undefined}
      data-cumulative={isAskRow ? row.askCumulative : isBidRow ? row.bidCumulative : undefined}
    >
      {/* BIDS — resting bid liquidity, bar grows from the price side. */}
      <div className="relative flex h-full items-center justify-end overflow-hidden px-1">
        <DepthBar widthPct={bidPct} align="right" color={BAR_COLOR.bid} />
        {showBid ? (
          <span
            className={`relative z-[1] truncate ${
              bidVal >= maxBookValue * 0.4
                ? "font-semibold text-(--app-text)"
                : "text-(--app-text) opacity-90"
            }`}
          >
            {formatDomSize(bidVal, unit)}
          </span>
        ) : null}
      </div>

      {/* PRICE — the axis of the ladder, with a compact buy/sell volume bar behind it. */}
      <div
        className={`relative flex h-full items-center justify-center overflow-hidden px-1 ${
          row.isBestBid || row.isBestAsk ? "font-semibold" : ""
        }`}
        style={{
          color: priceColor,
          background: row.isBestBid
            ? "color-mix(in srgb, var(--app-up) 12%, transparent)"
            : isLastPrice
              ? "color-mix(in srgb, var(--app-accent) 10%, transparent)"
            : undefined,
        }}
      >
        {volPct > 0 ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-[3px] left-1/2 flex -translate-x-1/2 overflow-hidden rounded-[1px]"
            style={{ width: `${volPct}%`, minWidth: MIN_BAR_PX }}
          >
            {soldShare > 0 ? (
              <span className="h-full" style={{ width: `${soldShare}%`, background: BAR_COLOR.tradeDown }} />
            ) : null}
            {boughtShare > 0 ? (
              <span className="h-full" style={{ width: `${boughtShare}%`, background: BAR_COLOR.tradeUp }} />
            ) : null}
          </span>
        ) : null}
        <span className={`relative z-[1] truncate ${row.isPoc ? "font-semibold" : ""}`}>
          {formatDomPrice(row.price, decimals)}
        </span>
      </div>

      {/* ASKS — resting ask liquidity, bar grows from the price side. */}
      <div className="relative flex h-full items-center justify-start overflow-hidden px-1">
        <DepthBar widthPct={askPct} align="left" color={BAR_COLOR.ask} />
        {showAsk ? (
          <span
            className={`relative z-[1] truncate ${
              askVal >= maxBookValue * 0.4
                ? "font-semibold text-(--app-text)"
                : "text-(--app-text) opacity-90"
            }`}
          >
            {formatDomSize(askVal, unit)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function Ladder({
  snapshot,
  unit,
  minNotionalUsd,
  baseAsset,
  autoCenter,
  rowOffset,
  onRowOffset,
  onRequestCenter,
  linkedPrice,
  paneId,
  symbol,
}: {
  snapshot: DomLadderSnapshot;
  unit: DomSizeUnit;
  minNotionalUsd: number;
  baseAsset: string;
  autoCenter: boolean;
  rowOffset: number;
  onRowOffset: (rows: number) => void;
  onRequestCenter: () => void;
  linkedPrice: number | null;
  paneId: string;
  symbol: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [viewportHeight, setViewportHeight] = useState(0);

  // The slice is cut to the real panel height; no pixel offset maths is needed.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setViewportHeight(host.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const { depth, step, rows, maxBookValue, maxRowVolume } = snapshot;
  const levels = depth.asks.length + depth.bids.length;

  const measuredRowCount = viewportHeight > 0 ? Math.floor(viewportHeight / ROW_HEIGHT_PX) : 31;
  // Use an even slice so the center marker can sit on the boundary between the
  // best bid row and the first ask row, rather than cutting through a row.
  const visibleRowCount = Math.max(10, measuredRowCount % 2 === 0 ? measuredRowCount : measuredRowCount - 1);
  const total = rows.length;
  const half = visibleRowCount / 2;
  const maxStart = Math.max(0, total - visibleRowCount);
  const centeredStart = Math.max(0, Math.min(maxStart, snapshot.spreadRowIndex - (half - 1)));
  const start = Math.max(0, Math.min(maxStart, centeredStart + rowOffset));
  const visible = rows.slice(start, start + Math.min(visibleRowCount, total));
  const offCenter = !autoCenter || start !== centeredStart;

  if (levels === 0 || rows.length === 0) {
    return <PanelEmpty text="No levels received yet." />;
  }

  const decimals = stepDecimals(step);
  const unitLabel = unit === "usd" ? "$" : baseAsset || "COIN";
  const unitSuffix = unit === "usd" ? " $" : baseAsset ? ` ${baseAsset}` : "";
  const rangeText =
    snapshot.rangeLow != null && snapshot.rangeHigh != null
      ? `${formatDomPrice(snapshot.rangeLow, decimals)} - ${formatDomPrice(snapshot.rangeHigh, decimals)}`
      : "—";

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="dom-ladder">
      {/* Three-column header: resting bids, price (traded volume bar), resting asks. */}
      <div
        className={`${GRID_COLS} shrink-0 text-[9px] font-semibold uppercase tracking-wide text-(--app-muted)`}
        style={{ background: "var(--app-panel)" }}
      >
        <span
          className="truncate px-1 py-[3px] text-right"
          title={`Resting bids${unitSuffix}`}
        >
          Bids {unitLabel}
        </span>
        <span
          className="truncate px-1 py-[3px] text-center"
          title="Traded volume at this price (bar shows sells and buys)"
        >
          Price
        </span>
        <span
          className="truncate px-1 py-[3px] text-left"
          title={`Resting asks${unitSuffix}`}
        >
          Asks {unitLabel}
        </span>
      </div>

      {/* Ladder rows: a fixed slice, with the spread boundary at the visual center. */}
      <div className="relative min-h-0 flex-1" ref={hostRef}>
        <div
          data-testid="dom-rows"
          data-centered={offCenter ? "0" : "1"}
          tabIndex={0}
          aria-label="Depth ladder, centred on the spread"
          className="h-full overflow-hidden outline-none focus-visible:ring-1 focus-visible:ring-(--app-accent)"
          onWheel={(event) => {
            if (event.deltaY === 0) return;
            onRowOffset(Math.sign(event.deltaY) * SCROLL_ROWS);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp") {
              event.preventDefault();
              onRowOffset(-SCROLL_ROWS);
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              onRowOffset(SCROLL_ROWS);
            } else if (event.key === "Home") {
              event.preventDefault();
              onRequestCenter();
            }
          }}
        >
          {visible.map((row) => (
            <DomRowView
              key={row.price}
              row={row}
              decimals={decimals}
              unit={unit}
              minNotionalUsd={minNotionalUsd}
              maxBookValue={maxBookValue}
              maxRowVolume={maxRowVolume}
              lastPrice={snapshot.lastPrice}
              step={step}
              showSpreadLine={!autoCenter}
              linkedPrice={linkedPrice}
              paneId={paneId}
              symbol={symbol}
            />
          ))}
        </div>

        {autoCenter ? (
          <span
            data-testid="dom-center-line"
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 z-20 h-px"
            style={{
              top: "50%",
              transform: "translateY(-50%)",
              background: "color-mix(in srgb, var(--app-text) 72%, var(--app-border))",
            }}
          />
        ) : null}

        {offCenter ? (
          <button
            type="button"
            data-testid="dom-recenter-pill"
            onClick={onRequestCenter}
            className="absolute right-2 bottom-2 z-10 inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-semibold text-(--app-text) shadow-sm hover:bg-(--app-hover)"
            style={{
              borderColor: "var(--app-border)",
              background: "var(--app-elevated)",
            }}
          >
            <Crosshair size={11} />
            Center
          </button>
        ) : null}
      </div>

      {/* Session footer */}
      <div
        data-testid="dom-footer"
        className="flex h-[22px] shrink-0 items-center gap-2.5 overflow-hidden border-t px-2 text-[10px] tabular-nums"
        style={{ borderColor: "var(--app-border)", background: "var(--app-panel)" }}
      >
        <span className="shrink-0 text-(--app-muted)">
          VOL{" "}
          <span className="font-semibold text-(--app-text)">
            {formatDomSize(snapshot.sessionVolume, unit)}
          </span>
        </span>
        <span className="shrink-0 text-(--app-muted)">
          Δ{" "}
          <span
            className="font-semibold"
            style={{ color: snapshot.sessionDelta >= 0 ? "var(--app-up)" : "var(--app-down)" }}
          >
            {formatDomSignedSize(snapshot.sessionDelta, unit)}
          </span>
        </span>
        <span className="min-w-0 truncate text-(--app-muted)">
          RANGE <span className="text-(--app-text)">{rangeText}</span>
        </span>
      </div>
    </div>
  );
}

/** The ladder body. Mounted by the Tape panel's DOM tab (and its own dock). */
function DomToolbar({
  requestedStep,
  stepOptions,
  onStepChange,
  minNotionalUsd,
  onMinNotionalChange,
  unit,
  baseAsset,
  onToggleUnit,
}: {
  requestedStep: number | null;
  stepOptions: number[];
  onStepChange: (value: number | null) => void;
  minNotionalUsd: number;
  onMinNotionalChange: (value: number) => void;
  unit: DomSizeUnit;
  baseAsset: string;
  onToggleUnit: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1 text-[11px]">
      <select
        aria-label="Price aggregation step"
        data-testid="dom-step-select"
        value={requestedStep == null ? "auto" : String(requestedStep)}
        onChange={(event) => {
          const raw = event.target.value;
          onStepChange(raw === "auto" ? null : Number(raw));
        }}
        title="Price aggregation step"
        className="h-[21px] rounded border px-1 text-[10px] text-(--app-text)"
        style={{ borderColor: "var(--app-border)", background: "var(--app-bg)" }}
      >
        <option value="auto">Auto</option>
        {stepOptions.map((option) => (
          <option key={option} value={String(option)}>
            {option}
          </option>
        ))}
      </select>

      <select
        aria-label="Minimum size filter"
        data-testid="dom-size-filter"
        value={minNotionalUsd}
        onChange={(event) => onMinNotionalChange(Number(event.target.value))}
        title="Filter levels below USD notional threshold"
        className="h-[21px] rounded border px-1 text-[10px] text-(--app-text)"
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
        aria-label="Toggle size unit"
        aria-pressed={unit === "base"}
        data-testid="dom-size-unit"
        onClick={onToggleUnit}
        title={unit === "usd" ? `Switch to ${baseAsset || "coin"} size` : "Switch to USD size"}
        className="h-[21px] rounded px-1 text-[10px] font-semibold text-(--app-text) hover:bg-(--app-hover)"
      >
        {unit === "usd" ? "USD" : baseAsset || "Coin"}
      </button>

    </div>
  );
}

/**
 * Memoised: the tape panel hosts it as a tab and repaints on every tape frame.
 * Without this, each tape paint would also rebuild the whole ladder.
 */
export const DomLadderView = memo(function DomLadderView({
  toolbarTarget = null,
}: {
  toolbarTarget?: HTMLElement | null;
}) {
  const paneId = useAppStore((s) => s.activePaneId);
  const symbol = useAppStore((s) => s.panes.find((p) => p.id === s.activePaneId)?.symbol ?? "");
  const linkedInspection = useSyncExternalStore(subscribeLinkedInspection, getLinkedInspection, getLinkedInspection);
  const linkedPrice = linkedInspection?.paneId === paneId && linkedInspection.symbol === symbol ? linkedInspection.price : null;
  const [snapshot, setSnapshot] = useState<DomLadderSnapshot | null>(null);
  const [status, setStatus] = useState<DepthStatus>("idle");
  const [requestedStep, setRequestedStep] = useState<number | null>(null);
  const minNotionalUsd = useAppStore((s) => s.orderflowMinNotionalUsd);
  const setMinNotionalUsd = useAppStore((s) => s.setOrderflowMinNotionalUsd);
  const unit = useAppStore((s) => s.orderflowSizeUnit);
  const setUnit = useAppStore((s) => s.setOrderflowSizeUnit);
  const [autoCenter, setAutoCenter] = useState(true);
  const [rowOffset, setRowOffset] = useState(0);
  const [hoverPaused, setHoverPaused] = useState(false);

  const modelRef = useRef<DomLadderModel | null>(null);
  const requestedStepRef = useRef<number | null>(null);
  const unitRef = useRef<DomSizeUnit>("usd");
  const hoverPausedRef = useRef(false);
  requestedStepRef.current = requestedStep;
  unitRef.current = unit;
  hoverPausedRef.current = hoverPaused;

  const baseAsset = symbol ? getSymbol(symbol).base : "";

  useEffect(() => {
    setRequestedStep(null);
    setSnapshot(null);
    setAutoCenter(true);
    setRowOffset(0);
    modelRef.current = null;

    if (!symbol) {
      setStatus("idle");
      return;
    }

    const model = new DomLadderModel();
    modelRef.current = model;
    const contract = appSymbolForStreams(symbol);
    const depthStream = partialDepthStreamName(contract);
    const tradeStream = aggTradeStreamName(toBinanceSymbol(contract));
    setStatus(depthStreams.getStatus(depthStream));

    const batcher = createFrameBatcher(() => {
      if (modelRef.current !== model || hoverPausedRef.current) return;
      setSnapshot(model.snapshot(requestedStepRef.current, unitRef.current));
    }, PAINT_INTERVAL_MS);

    const offDepth = depthStreams.subscribe(depthStream, (frame) => {
      const book = normalizeDepthEvent(frame.data);
      if (!book) return;
      const result = model.ingestDepth(book, DEFAULT_DEPTH_LEVELS);
      if (result === "out-of-order") return;
      batcher();
    });

    const offTrades = orderflowStreams.subscribe(tradeStream, (frame) => {
      const event = normalizeAggTradeEvent(frame.data);
      if (!event || event.symbol !== contract) return;
      if (!model.ingestTrade(event.trade)) return;
      batcher();
    });

    const statusTimer = window.setInterval(() => {
      setStatus(depthStreams.getStatus(depthStream));
    }, 1_000);
    setStatus(depthStreams.getStatus(depthStream));

    return () => {
      offDepth();
      offTrades();
      batcher.cancel();
      window.clearInterval(statusTimer);
      if (modelRef.current === model) modelRef.current = null;
    };
  }, [symbol]);

  useEffect(() => {
    const model = modelRef.current;
    if (!model) return;
    setSnapshot(model.snapshot(requestedStep, unit));
  }, [requestedStep, unit]);

  const autoStep = snapshot?.autoStep ?? null;
  const stepOptions = useMemo(
    () => (autoStep != null ? buildStepOptions(autoStep) : []),
    [autoStep],
  );

  const handleHoverChange = useCallback((paused: boolean) => {
    setHoverPaused(paused);
    if (!paused) {
      const model = modelRef.current;
      if (model) setSnapshot(model.snapshot(requestedStepRef.current, unitRef.current));
    }
  }, []);

  const handleCenter = useCallback(() => {
    const model = modelRef.current;
    if (model) {
      model.recenter();
      setSnapshot(model.snapshot(requestedStepRef.current, unitRef.current));
    }
    setAutoCenter(true);
    setRowOffset(0);
  }, []);

  const handleRowOffset = useCallback((delta: number) => {
    setAutoCenter(false);
    setRowOffset((current) => current + delta);
  }, []);

  const toolbar = (
    <DomToolbar
      requestedStep={requestedStep}
      stepOptions={stepOptions}
      onStepChange={(value) => {
        setRequestedStep(value);
        setAutoCenter(true);
        setRowOffset(0);
      }}
      minNotionalUsd={minNotionalUsd}
      onMinNotionalChange={setMinNotionalUsd}
      unit={unit}
      baseAsset={baseAsset}
      onToggleUnit={() => setUnit(unit === "usd" ? "base" : "usd")}
    />
  );

  return (
    <div
      className="relative flex h-full min-h-0 flex-col overflow-hidden bg-[var(--app-panel)]"
      data-testid="dom-panel"
      data-paused={hoverPaused ? "true" : undefined}
      onPointerEnter={() => handleHoverChange(true)}
      onPointerLeave={() => handleHoverChange(false)}
    >
      {toolbarTarget ? createPortal(toolbar, toolbarTarget) : toolbar}

      {status === "stale" ? (
        <p
          className="border-t border-(--app-border) px-2 py-1 text-[11px] leading-[15px] text-(--app-meta)"
          data-testid="dom-stale-note"
        >
          No book update for more than 5 seconds — the values below are not live.
        </p>
      ) : null}

      {snapshot ? (
        <Ladder
          snapshot={snapshot}
          unit={unit}
          minNotionalUsd={minNotionalUsd}
          baseAsset={baseAsset}
          autoCenter={autoCenter}
          rowOffset={rowOffset}
          onRowOffset={handleRowOffset}
          onRequestCenter={handleCenter}
          linkedPrice={linkedPrice}
          paneId={paneId}
          symbol={symbol}
        />
      ) : status === "connecting" ? (
        <PanelWaiting label="Waiting for the first book update" rows={8} rowHeight={18} />
      ) : status === "stale" ? (
        <PanelEmpty
          text="Book updates stopped."
          hint={`Binance pushes the top ${DEFAULT_DEPTH_LEVELS} levels every ${DEFAULT_DEPTH_SPEED}; nothing has arrived for over 5 seconds.`}
        />
      ) : (
        <PanelEmpty
          text="No book yet."
          hint="Open a symbol on the chart — this panel reads Binance's public partial book depth stream."
        />
      )}
      <OrderflowInspectionCard paneId={paneId} symbol={symbol} scope="dom" />
    </div>
  );
});

export function DomLadderPanel() {
  // One switch: the dock entry. Unmounted while closed means no subscription
  // exists at all, so no socket and no timer.
  const visible = useAppStore((s) => s.rightOpen && s.rightPanelOpen && s.rightDock === "depth");
  if (!visible) return null;
  return <DomLadderView />;
}
