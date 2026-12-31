"use client";

import { useEffect as useReactEffect, useState as useReactState, type ReactNode } from "react";
import { formatPrice } from "@/lib/maws/feed";
import { formatTicker } from "@/lib/maws/universe";
import { liveApi } from "@/lib/live/api";
import { useLiveStore } from "@/lib/live/store";
import { useBrokerBook } from "@/lib/selectors/broker";
import { useAppStore } from "@/lib/store";
import {
  dispatchCancelOrder,
  dispatchClosePosition,
  dispatchRemoveProtection,
} from "@/lib/trading/dispatch";
import { useCanTrade } from "@/lib/trading/can-trade";
import { formatNum, formatSignedNum, formatSignedUsd } from "@/lib/trading/format";
import { PerformancePanel } from "@/components/trading/PerformancePanel";
import { timezoneIana } from "@/lib/timezone";
import { PanelEmpty, PanelFailed, PanelWaiting } from "@/components/ui/panel-states";
import { useQuotes } from "@/lib/use-quotes";
import type { HistoryIncomeDto, HistoryOrderDto, LiveHistoryDto } from "@/lib/live/types";
import type { OrderHistoryEntry } from "@/types";
import { ChevronsDown, Maximize2, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";

// ── Shared table chrome ──────────────────────────────────────────────────────
// One compact, app-native table look for every tab: small uppercase headers,
// hairline row borders, tabular numbers, and a subtle row hover.

const PANEL_TAB_TITLE = {
  positions: "Positions",
  orders: "Orders",
  orderHistory: "Order History",
  balanceHistory: "Balance History",
  performance: "Performance",
} as const;

const TABLE = "w-full text-left text-[length:var(--app-fs-12)] tabular-nums";
const THEAD = "sticky top-0 z-10 border-b border-(--app-border) bg-[var(--maws-panel)] text-(--app-muted)";
const TH = "px-3 py-2 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.08em] whitespace-nowrap";
const TD = "px-3 py-2 whitespace-nowrap";
const ROW = "border-b border-(--app-border)/60 text-(--app-text) transition-colors hover:bg-(--app-hover)";

/** Re-renders once per second so relative timestamps stay current. */
function useNowTick(enabled: boolean): number {
  const [now, setNow] = useReactState(() => Date.now());
  useReactEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [enabled]);
  return now;
}

/** Live · updated 2s ago / Stale · last update 48s ago */
export function FreshnessBadge({ live }: { live: boolean }) {
  const markPrice = useLiveStore((s) => s.markPrice);
  const now = useNowTick(live && markPrice != null);
  if (!live || !markPrice) return null;
  const { connected, stale, lastEventAt } = markPrice;
  if (!connected && lastEventAt == null) return null;
  const ageS = lastEventAt == null ? null : Math.max(0, Math.round((now - lastEventAt) / 1000));
  const isStale = stale || ageS == null || ageS > 15;
  const label = isStale
    ? `Stale · ${ageS == null ? "—" : `${ageS}s`} ago`
    : `Live · ${ageS}s ago`;
  return (
    <span
      className="inline-flex items-center gap-1 whitespace-nowrap text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.06em]"
      style={{ color: isStale ? "#f0b90b" : "var(--app-up)" }}
    >
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: isStale ? "#f0b90b" : "var(--app-up)" }}
      />
      {label}
    </span>
  );
}

function Metric({
  label,
  value,
  tone = "muted",
  title,
}: {
  label: string;
  value: string;
  tone?: "up" | "down" | "muted";
  title?: string;
}) {
  const color =
    tone === "up"
      ? "color-mix(in srgb, var(--app-up) 72%, var(--app-text))"
      : tone === "down"
        ? "color-mix(in srgb, var(--app-down) 72%, var(--app-text))"
        : "var(--app-text)";
  return (
    <span className="inline-flex shrink-0 items-baseline gap-1 whitespace-nowrap" title={title ?? label}>
      <span className="text-[length:var(--app-fs-10)] font-semibold uppercase leading-none tracking-[0.06em] text-(--app-muted)">{label}</span>
      <span className="text-[length:var(--app-fs-11)] font-semibold leading-none tabular-nums" style={{ color }}>{value}</span>
    </span>
  );
}

/** P&L values always carry an explicit sign: +0.00 / -1.23. Zero counts as positive. */
function formatSigned(value: number): string {
  return formatSignedNum(value);
}

/**
 * Unrealized P&L cell: value plus a non-intrusive "stale" marker when the
 * number is still the fill-time ACCOUNT_UPDATE snapshot (markPriceStale).
 * Display only — never recomputes PnL.
 */
export function PnlCell({
  pnl,
  markPriceStale,
  markAgeMs,
}: {
  pnl: number;
  markPriceStale?: boolean;
  protectionStatus?: "PROTECTED" | "UNPROTECTED";
  markAgeMs?: number;
}) {
  const ageS = markAgeMs != null ? Math.max(0, Math.round(markAgeMs / 1000)) : null;
  return (
    <span
      title={markPriceStale && ageS != null ? `PnL from fill snapshot; mark age ${ageS}s` : undefined}
    >
      {formatSignedUsd(pnl)}
      {markPriceStale ? (
        <span
          role="status"
          aria-label={ageS != null ? `Unrealized PnL is a fill-time snapshot, mark age ${ageS} seconds` : "Unrealized PnL is a fill-time snapshot"}
          className="ml-1 align-[2px] text-[length:var(--app-fs-10)] font-bold uppercase text-[#f0b90b]"
        >
          stale
        </span>
      ) : null}
    </span>
  );
}

/**
 * Risk bar: how much of the entry→stop distance price has already given up.
 * Display only — it reads the stop the exchange book reports, never recomputes
 * one. Positions without a stop have no bar.
 */
function RiskBar({ entry, last, sl }: { entry: number; last: number; sl: number | null }) {
  if (sl == null) return null;
  const span = Math.abs(entry - sl);
  if (!(span > 0)) return null;
  const progress = Math.max(0, Math.min(1, Math.abs(last - entry) / span));
  const critical = progress >= 0.8;
  const pct = Math.round(progress * 100);
  return (
    <span
      role="img"
      aria-label={`Risk: ${pct}% of the way from entry to stop loss`}
      title={`${pct}% of the way from entry to stop loss`}
      className="mt-1 block h-[3px] w-[60px] overflow-hidden rounded-full bg-(--app-faint)/40"
    >
      <span
        className="block h-full rounded-full"
        style={{
          width: `${Math.max(2, pct)}%`,
          background: critical ? "var(--app-down)" : "var(--app-accent)",
        }}
      />
    </span>
  );
}

function formatStamp(ms: number, timeZone = "UTC") {
  const d = new Date(ms);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

/** Compact rounded badge tinted with an opaque mix of its color and the panel. */
function Pill({
  color,
  children,
  title,
}: {
  color: string;
  children: ReactNode;
  title?: string;
}) {
  return (
    <span
      title={title}
      className="inline-flex h-[18px] shrink-0 items-center rounded-[3px] px-1.5 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.04em]"
      style={{
        color,
        background: `color-mix(in srgb, ${color} 14%, var(--maws-panel))`,
        border: `1px solid color-mix(in srgb, ${color} 32%, transparent)`,
      }}
    >
      {children}
    </span>
  );
}

function SideBadge({ side }: { side: "long" | "short" | "buy" | "sell" }) {
  const isUp = side === "long" || side === "buy";
  return (
    <Pill color={isUp ? "var(--app-accent)" : "var(--app-down)"}>
      {isUp ? (side === "buy" ? "Buy" : "Long") : side === "sell" ? "Sell" : "Short"}
    </Pill>
  );
}

function StatusTone({ status }: { status: string }) {
  const color =
    status === "filled"
      ? "var(--app-up)"
      : status === "cancelled"
        ? "var(--app-warn)"
        : status === "rejected"
          ? "var(--app-down)"
          : "var(--app-muted)";
  return <Pill color={color}>{status}</Pill>;
}

function SymbolChip({ symbol }: { symbol: string }) {
  return (
    <span className="inline-flex items-center rounded-[3px] bg-(--app-hover) px-1.5 py-[3px] text-[length:var(--app-fs-11)] font-medium text-(--app-text)">
      {formatTicker(symbol)}
    </span>
  );
}

/** Small bordered action button used in table rows and tab toolbars. */
function ActionButton({
  children,
  onClick,
  disabled = false,
  title,
  tone = "muted",
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  tone?: "muted" | "warn" | "danger" | "accent";
}) {
  const toneClass =
    tone === "danger"
      ? "hover:border-(--app-down) hover:text-(--app-down)"
      : tone === "warn"
        ? "hover:border-[#f0b90b] hover:text-[#f0b90b]"
        : tone === "accent"
          ? "hover:border-(--app-accent) hover:text-(--app-accent)"
          : "hover:border-(--app-muted) hover:text-(--app-text)";
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[4px] border border-(--app-border) bg-transparent px-2 text-[length:var(--app-fs-11)] font-medium text-(--app-muted) transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${toneClass}`}
    >
      {children}
    </button>
  );
}

// ── Metrics ─────────────────────────────────────────────────────────────────

export function useTradingMetrics() {
  const connected = useAppStore((s) => s.connectedBroker);
  const leverage = useAppStore((s) => s.chartSettings.defaultLeverage);
  const liveAccount = useLiveStore((s) => s.account);
  // Authoritative lifetime metrics from the server-side exchange income
  // ledger — NOT the capped latest-50-fill list.
  const liveMetrics = useLiveStore((s) => s.accountMetrics);
  const liveFills = useLiveStore((s) => s.fills);
  // Exactly one book (live for binance) — never a mix.
  const { orders, positions } = useBrokerBook();
  const quotes = useQuotes();
  const lastOf = (symbol: string) => quotes.find((q) => q.symbol === symbol)?.last ?? 0;
  const live = connected === "binance";
  const liveAcc = liveAccount ?? {
    balance: 0,
    available: 0,
    equity: 0,
    margin: 0,
    unrealized: 0,
    fetchedAt: null,
    equitySource: "fallback" as const,
  };
  const liveMetricsSafe = liveMetrics ?? { realizedPnl: 0, commission: 0, fundingFee: 0, netRealized: 0, fetchedAt: null };
  const unrealized = live ? liveAcc.unrealized : 0;
  const margin = live ? liveAcc.margin : 0;
  const equity = live ? liveAcc.equity : 0;
  const accountBalance = live ? liveAcc.balance : 0;
  const available = live ? liveAcc.available : 0;
  const realizedShown = live ? liveMetricsSafe.realizedPnl : 0;
  // Share of equity that is still free margin (100% = no margin in use).
  const buffer = equity > 0 ? Math.max(0, Math.min(100, (1 - margin / equity) * 100)) : 100;
  const pnlTone = (v: number): "up" | "down" | "muted" =>
    v > 0 ? "up" : v < 0 ? "down" : "muted";

  return {
    connected,
    live,
    leverage,
    liveAcc,
    liveMetrics: liveMetricsSafe,
    liveFills,
    orders,
    positions,
    lastOf,
    accountBalance,
    equity,
    realizedShown,
    unrealized,
    margin,
    available,
    buffer,
    pnlTone,
  };
}

export function TradingMetrics() {
  const {
    live,
    liveMetrics,
    accountBalance,
    equity,
    realizedShown,
    unrealized,
    available,
    buffer,
  } = useTradingMetrics();

  return (
    <div className="flex shrink-0 items-center gap-3 whitespace-nowrap">
      <Metric label="BAL" title="Balance" value={formatNum(accountBalance)} />
      <Metric label="EQ" title="Equity" value={formatNum(equity)} />
      {live ? (
        <>
          <Metric
            label="RLZ"
            title="Realized P&L"
            value={formatSigned(liveMetrics.realizedPnl)}
            tone={liveMetrics.realizedPnl >= 0 ? "up" : "down"}
          />
          <Metric label="COM" title="Commission" value={formatNum(liveMetrics.commission)} />
          <Metric
            label="FND"
            title="Funding"
            value={formatSigned(liveMetrics.fundingFee)}
            tone={liveMetrics.fundingFee >= 0 ? "up" : "down"}
          />
          <Metric
            label="NET"
            title="Net realized"
            value={formatSigned(liveMetrics.netRealized)}
            tone={liveMetrics.netRealized >= 0 ? "up" : "down"}
          />
        </>
      ) : (
        <Metric
          label="RLZ"
          title="Realized P&L"
          value={formatSigned(realizedShown)}
          tone={realizedShown >= 0 ? "up" : "down"}
        />
      )}
      <Metric
        label="UPNL"
        title="Unrealized P&L"
        value={formatSigned(unrealized)}
        tone={unrealized >= 0 ? "up" : "down"}
      />
      <Metric label="AVL" title="Available" value={formatNum(available)} />
      <Metric label="BUF" title="Buffer (free margin share)" value={`${formatNum(buffer, 0)}%`} />
    </div>
  );
}

// ── Position rows ───────────────────────────────────────────────────────────

export type PosRow = {
  id: string;
  symbol: string;
  side: "long" | "short";
  entry: number;
  qty: number;
  tp: number | null;
  sl: number | null;
  liq: number | null;
  leverage: number;
  last: number;
  pnl: number;
  notional: number;
  margin: number;
  marginType?: string;
  /** PnL-freshness provenance from the live DTO (live branch only). */
  markAgeMs?: number;
  markPriceStale?: boolean;
  protectionStatus?: "PROTECTED" | "UNPROTECTED";
  /** Optimistic fill marker: quantity is not confirmed by the exchange yet. */
  pending?: boolean;
};

export function computePosRows(
  positions: Array<{ id: string; symbol: string; side: "long" | "short"; entry: number; qty: number; leverage: number; tp: number | null; sl: number | null; liq: number | null; mark?: number; unrealized?: number; notional?: number; marginType?: string; isolatedMargin?: number; isolatedWallet?: number; markAgeMs?: number; markPriceStale?: boolean; protectionStatus?: "PROTECTED" | "UNPROTECTED" }>,
  live: boolean,
  lastOf: (symbol: string) => number,
): PosRow[] {
  return live
    ? positions.map((p) => {
        const last = (p.mark && p.mark > 0) ? p.mark : p.entry;
        const pnl = (p.mark && p.mark > 0) ? (p.side === "long" ? (last - p.entry) * p.qty : (p.entry - last) * p.qty) : (p.unrealized ?? 0);
        const notional = p.qty * last;
        const margin = (p.marginType === "isolated" && p.isolatedWallet != null && p.isolatedWallet > 0)
          ? p.isolatedWallet
          : (p.marginType === "isolated" && p.isolatedMargin != null && p.isolatedMargin > 0)
            ? p.isolatedMargin
            : notional / Math.max(1, p.leverage);
        return {
          id: p.id,
          symbol: p.symbol,
          side: p.side,
          entry: p.entry,
          qty: p.qty,
          tp: p.tp,
          sl: p.sl,
          liq: p.liq,
          leverage: p.leverage,
          last,
          pnl,
          notional,
          margin,
          marginType: p.marginType,
          markAgeMs: p.markAgeMs,
          markPriceStale: p.markPriceStale === true,
          protectionStatus: p.protectionStatus,
        };
      })
    : positions.map((p) => {
        const streamPrice = lastOf(p.symbol);
        const last = streamPrice > 0 ? streamPrice : p.entry;
        const notional = p.qty * last;
        return {
          id: p.id,
          symbol: p.symbol,
          side: p.side,
          entry: p.entry,
          qty: p.qty,
          tp: p.tp,
          sl: p.sl,
          liq: p.liq,
          leverage: p.leverage,
          last,
          pnl: p.side === "long" ? (last - p.entry) * p.qty : (p.entry - last) * p.qty,
          notional,
          margin: notional / Math.max(1, p.leverage),
        };
      });
}

// ── Positions tab ───────────────────────────────────────────────────────────

function PositionsTable({
  rows,
  live,
  mutationBlocked,
  mutationReason = "Switching profile…",
}: {
  rows: PosRow[];
  live: boolean;
  mutationBlocked: boolean;
  mutationReason?: string;
}) {
  return (
    <table className={`${TABLE} min-w-[940px]`}>
      <thead className={THEAD}>
        <tr>
          <th className={TH}>Symbol</th>
          <th className={`${TH} text-right`}>Entry</th>
          <th className={`${TH} text-right`}>Mark</th>
          <th className={`${TH} text-right`}>TP</th>
          <th className={`${TH} text-right`}>SL</th>
          <th className={`${TH} text-right`}>Liq.</th>
          <th className={`${TH} text-right`}>Margin</th>
          <th className={`${TH} text-right`}>Lev</th>
          <th className={`${TH} text-right`}>Size</th>
          <th className={`${TH} text-right`}>Unrealized P&L</th>
          <th className={`${TH} text-right`}>Actions</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => {
          const pnl = p.pnl;
          const notional = p.notional;
          const mgn = p.margin;
          // Binance ROE% is PnL / initial margin (qty × entry / leverage),
          // not PnL / notional — otherwise the % ignores leverage.
          const initialMargin = mgn > 0 ? mgn : notional / Math.max(1, p.leverage);
          const pct = initialMargin === 0 ? 0 : (pnl / initialMargin) * 100;
          const pnlTone = pnl >= 0 ? "text-[var(--app-up)]" : "text-[var(--app-down)]";
          return (
            <tr key={p.id} className={ROW}>
              <td className={TD}>
                <span className="flex items-center gap-1.5">
                  <span className="font-semibold">{formatTicker(p.symbol)}</span>
                  <SideBadge side={p.side} />
                  {p.pending && (
                    <Pill color="var(--app-warn)" title="Order acknowledged; waiting for the exchange position">
                      pending
                    </Pill>
                  )}
                  {p.protectionStatus === "UNPROTECTED" && (
                    <Pill color="var(--app-down)" title="The recorded TP/SL protection is missing or could not be confirmed">
                      Unprotected
                    </Pill>
                  )}
                </span>
                <RiskBar entry={p.entry} last={p.last} sl={p.sl} />
              </td>
              <td className={`${TD} text-right`}>{formatPrice(p.symbol, p.entry)}</td>
              <td className={`${TD} text-right`}>{formatPrice(p.symbol, p.last)}</td>
              <td className={`${TD} text-right`}>{p.tp == null ? <span className="text-(--app-muted)">—</span> : formatPrice(p.symbol, p.tp)}</td>
              <td className={`${TD} text-right`}>{p.sl == null ? <span className="text-(--app-muted)">—</span> : formatPrice(p.symbol, p.sl)}</td>
              <td className={`${TD} text-right text-(--app-muted)`}>{p.liq == null ? "—" : formatPrice(p.symbol, p.liq)}</td>
              <td className={`${TD} text-right`}>{formatNum(mgn)}</td>
              <td className={`${TD} text-right text-(--app-muted)`}>{p.leverage}x</td>
              <td className={`${TD} text-right`}>{formatNum(notional)}</td>
              <td className={`${TD} text-right`}>
                <span className={`block font-semibold ${pnlTone}`}>
                  <PnlCell pnl={pnl} markPriceStale={p.markPriceStale} markAgeMs={p.markAgeMs} />
                </span>
                <span className={`block text-[length:var(--app-fs-11)] ${pnlTone}`}>{formatSignedNum(pct)}%</span>
              </td>
              <td className={`${TD} text-right`}>
                <span className="inline-flex items-center gap-1.5">
                  {live && (p.tp != null || p.sl != null || p.protectionStatus != null) && (
                    <ActionButton
                      tone="warn"
                      disabled={mutationBlocked}
                      title={mutationBlocked ? mutationReason : "Cancel all TP/SL orders for this position"}
                      onClick={() => {
                        if (window.confirm(`Remove all TP/SL protection for ${formatTicker(p.symbol)}?`)) {
                          void dispatchRemoveProtection(p.symbol);
                        }
                      }}
                    >
                      Remove TP/SL
                    </ActionButton>
                  )}
                  <ActionButton
                    tone="danger"
                    disabled={mutationBlocked || p.pending === true}
                    title={mutationBlocked ? mutationReason : "Close this position at market"}
                    onClick={() => {
                      void dispatchClosePosition(p.id);
                    }}
                  >
                    Close
                  </ActionButton>
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

// ── Orders tab ──────────────────────────────────────────────────────────────

function OrdersTable({
  rows,
  mutationBlocked,
  mutationReason = "Switching profile…",
}: {
  rows: Array<{ id: string; symbol: string; side: "buy" | "sell"; type: string; qty: number; price: number; pending?: boolean }>;
  mutationBlocked: boolean;
  mutationReason?: string;
}) {
  return (
    <table className={`${TABLE} min-w-[540px]`}>
      <thead className={THEAD}>
        <tr>
          <th className={TH}>Symbol</th>
          <th className={TH}>Side</th>
          <th className={TH}>Type</th>
          <th className={`${TH} text-right`}>Qty</th>
          <th className={`${TH} text-right`}>Price</th>
          <th className={`${TH} text-right`} />
        </tr>
      </thead>
      <tbody>
        {rows.map((o) => (
          <tr key={o.id} className={ROW}>
            <td className={TD}>
              <span className="font-semibold">{formatTicker(o.symbol)}</span>
            </td>
            <td className={TD}><SideBadge side={o.side} /></td>
            <td className={`${TD} capitalize`}>{o.type}{o.pending ? " · pending" : ""}</td>
            <td className={`${TD} text-right`}>{formatNum(o.qty)}</td>
            <td className={`${TD} text-right`}>{formatPrice(o.symbol, o.price)}</td>
            <td className={`${TD} text-right`}>
              {o.pending ? null : (
                <ActionButton
                  tone="danger"
                  disabled={mutationBlocked}
                  title={mutationBlocked ? mutationReason : "Cancel this order"}
                  onClick={() => {
                    void dispatchCancelOrder(o.id);
                  }}
                >
                  Cancel
                </ActionButton>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ── History tabs ────────────────────────────────────────────────────────────

type OrderFilter = "all" | "filled" | "cancelled" | "rejected";
type OrderStatusKind = Exclude<OrderFilter, "all"> | "other";

type OrderHistoryRow = {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: "buy" | "sell";
  type: string;
  qty: number;
  price: number;
  status: string;
  statusKind: OrderStatusKind;
  time: number;
};

/** Exchange order status → the filter buckets the Order History tab shows. */
function orderStatusKind(status: string): OrderStatusKind {
  const s = status.toUpperCase();
  if (s === "FILLED") return "filled";
  if (s === "CANCELED" || s === "CANCELLED" || s === "EXPIRED") return "cancelled";
  if (s === "REJECTED") return "rejected";
  return "other";
}

function mapHistoryOrders(orders: HistoryOrderDto[]): OrderHistoryRow[] {
  return orders.map((o) => {
    const avg = Number(o.avgPrice);
    const px = Number(o.price);
    const executed = Number(o.executedQty);
    const kind = orderStatusKind(o.status);
    return {
      id: o.exchangeOrderId,
      clientOrderId: o.clientOrderId ?? "",
      symbol: o.symbol,
      side: o.side === "SELL" ? "sell" : "buy",
      type: o.type.toLowerCase(),
      qty: Number.isFinite(executed) && executed > 0 ? executed : Number(o.origQty),
      price: Number.isFinite(avg) && avg > 0 ? avg : Number.isFinite(px) ? px : 0,
      status: kind === "other" ? o.status.toLowerCase() : kind,
      statusKind: kind,
      time: o.time,
    };
  });
}

function OrderHistoryTab({
  orders,
  stampTz,
  filter,
  onFilter,
  onRefresh,
  refreshing,
}: {
  orders: OrderHistoryRow[];
  stampTz: string;
  filter: OrderFilter;
  onFilter: (filter: OrderFilter) => void;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const counts = {
    all: orders.length,
    filled: orders.filter((o) => o.statusKind === "filled").length,
    cancelled: orders.filter((o) => o.statusKind === "cancelled").length,
    rejected: orders.filter((o) => o.statusKind === "rejected").length,
  };
  const visible = filter === "all" ? orders : orders.filter((o) => o.statusKind === filter);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-(--app-border) px-3 py-2">
        <div className="inline-flex items-center gap-0.5 rounded-[5px] border border-(--app-border) p-0.5">
          {(
            [
              { id: "all", label: "All", count: counts.all },
              { id: "filled", label: "Filled", count: counts.filled },
              { id: "cancelled", label: "Cancelled", count: counts.cancelled },
              { id: "rejected", label: "Rejected", count: counts.rejected },
            ] as const
          ).map((f) => {
            const on = filter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => onFilter(f.id)}
                className={`h-[22px] rounded-[3px] px-2 text-[length:var(--app-fs-11)] font-medium transition-colors ${
                  on
                    ? "bg-(--app-hover) text-(--app-text)"
                    : "text-(--app-muted) hover:text-(--app-text)"
                }`}
              >
                {f.label}
                <span className="ml-1 tabular-nums opacity-70">{f.count}</span>
              </button>
            );
          })}
        </div>
        <div className="ml-auto">
          <ActionButton tone="accent" onClick={onRefresh} disabled={refreshing} title="Reload order history from the server">
            <RefreshCw size={11} className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined} />
            Refresh
          </ActionButton>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {visible.length === 0 ? (
          <PanelEmpty text="No orders match this filter." hint="Choose another filter or refresh." />
        ) : (
          <table className={`${TABLE} min-w-[820px]`}>
            <thead className={THEAD}>
              <tr>
                <th className={TH}>Symbol</th>
                <th className={TH}>Side</th>
                <th className={TH}>Type</th>
                <th className={`${TH} text-right`}>Qty</th>
                <th className={`${TH} text-right`}>Avg fill / price</th>
                <th className={TH}>Status</th>
                <th className={TH}>Time</th>
                <th className={TH}>Order ID</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((o) => (
                <tr key={`${o.id}-${o.time}`} className={ROW}>
                  <td className={TD}><SymbolChip symbol={o.symbol} /></td>
                  <td className={TD}><SideBadge side={o.side} /></td>
                  <td className={`${TD} capitalize`}>{o.type}</td>
                  <td className={`${TD} text-right`}>{formatNum(o.qty)}</td>
                  <td className={`${TD} text-right`}>{o.price > 0 ? formatPrice(o.symbol, o.price) : "—"}</td>
                  <td className={TD}><StatusTone status={o.status} /></td>
                  <td className={`${TD} text-(--app-muted)`}>{o.time > 0 ? formatStamp(o.time, stampTz) : "—"}</td>
                  <td className={`${TD} font-mono text-[length:var(--app-fs-11)] text-(--app-muted)`}>{o.id}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

const INCOME_LABEL: Record<string, string> = {
  REALIZED_PNL: "Realized P&L",
  COMMISSION: "Commission",
  FUNDING_FEE: "Funding fee",
};

function incomeLabel(type: string): string {
  return INCOME_LABEL[type] ?? type.toLowerCase().replace(/_/g, " ");
}

function incomeTone(type: string): string {
  if (type === "REALIZED_PNL") return "var(--app-accent)";
  if (type === "COMMISSION") return "#f0b90b";
  if (type === "FUNDING_FEE") return "var(--app-text)";
  return "var(--app-muted)";
}

function BalanceHistoryTab({
  income,
  stampTz,
  onRefresh,
  refreshing,
}: {
  income: HistoryIncomeDto[];
  stampTz: string;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  let realized = 0;
  let commission = 0;
  let funding = 0;
  for (const row of income) {
    const amount = Number(row.amount);
    if (!Number.isFinite(amount)) continue;
    if (row.incomeType === "REALIZED_PNL") realized += amount;
    else if (row.incomeType === "COMMISSION") commission += amount;
    else if (row.incomeType === "FUNDING_FEE") funding += amount;
  }
  const net = realized + commission + funding;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-(--app-border) px-3 py-2 text-[length:var(--app-fs-11)]">
        <span className="text-(--app-muted)">
          Recent {income.length} entries
        </span>
        <span className="text-(--app-muted)">
          Realized <span className="ml-1 font-semibold tabular-nums text-[var(--app-text)]">{formatSigned(realized)}</span>
        </span>
        <span className="text-(--app-muted)">
          Commission <span className="ml-1 font-semibold tabular-nums text-[var(--app-text)]">{formatSigned(commission)}</span>
        </span>
        <span className="text-(--app-muted)">
          Funding <span className="ml-1 font-semibold tabular-nums text-[var(--app-text)]">{formatSigned(funding)}</span>
        </span>
        <span className="text-(--app-muted)">
          Net <span className={`ml-1 font-semibold tabular-nums ${net >= 0 ? "text-[var(--app-up)]" : "text-[var(--app-down)]"}`}>{formatSigned(net)}</span>
        </span>
        <div className="ml-auto">
          <ActionButton tone="accent" onClick={onRefresh} disabled={refreshing} title="Reload balance history from the server">
            <RefreshCw size={11} className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined} />
            Refresh
          </ActionButton>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <table className={`${TABLE} min-w-[620px]`}>
          <thead className={THEAD}>
            <tr>
              <th className={TH}>Time</th>
              <th className={TH}>Type</th>
              <th className={TH}>Symbol</th>
              <th className={`${TH} text-right`}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {income.map((row, i) => {
              const amount = Number(row.amount);
              const tone = amount > 0 ? "text-[var(--app-up)]" : amount < 0 ? "text-[var(--app-down)]" : "text-(--app-text)";
              return (
                <tr key={`${row.ts}-${row.incomeType}-${i}`} className={ROW}>
                  <td className={`${TD} text-(--app-muted)`}>{formatStamp(row.ts, stampTz)}</td>
                  <td className={TD}>
                    <span className="inline-flex items-center gap-2">
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: incomeTone(row.incomeType) }}
                      />
                      {incomeLabel(row.incomeType)}
                    </span>
                  </td>
                  <td className={TD}>{row.symbol ? formatTicker(row.symbol) : <span className="text-(--app-muted)">—</span>}</td>
                  <td className={`${TD} text-right font-semibold ${tone}`}>
                    {Number.isFinite(amount) ? `${formatSignedNum(amount)} ${row.asset}` : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Bottom panel ────────────────────────────────────────────────────────────

export function PositionsPanel() {
  const tab = useAppStore((s) => s.bottomTab);
  const rowDensity = useAppStore((s) => s.rowDensity);
  const timezone = useAppStore((s) => s.chartSettings.timezone);
  const stampTz = timezoneIana(timezone);
  const setBottomOpen = useAppStore((s) => s.setBottomOpen);
  const setBottomHeight = useAppStore((s) => s.setBottomHeight);
  const liveProfileId = useLiveStore((s) => s.profileId);
  const livePhase = useLiveStore((s) => s.phase);
  const liveReady = useLiveStore((s) => s.ready);
  const pendingOrders = useLiveStore((s) => s.pendingOrders);
  const pendingFills = useLiveStore((s) => s.pendingFills);
  const gate = useCanTrade();
  const { live, liveAcc, liveFills, orders, positions, lastOf } = useTradingMetrics();
  const [orderFilter, setOrderFilter] = useState<OrderFilter>("all");

  // Durable history (orders_log + account_income). Loaded lazily, only while a
  // history tab is open, so the panel does no extra work in the common case.
  const [history, setHistory] = useState<LiveHistoryDto | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [historyReload, setHistoryReload] = useState(0);
  const wantsHistory = tab === "orderHistory" || tab === "balanceHistory";

  useEffect(() => {
    if (!live || !liveReady || !wantsHistory) return;
    let cancelled = false;
    setHistoryLoading(true);
    setHistoryFailed(false);
    liveApi
      .history(200)
      .then((data) => {
        if (cancelled) return;
        setHistory(data);
        setHistoryLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setHistoryFailed(true);
        setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [live, liveReady, wantsHistory, liveProfileId, historyReload]);

  // A profile switch must not show the previous account's history.
  useEffect(() => {
    setHistory(null);
  }, [liveProfileId]);

  const mutationBlocked = livePhase === "switching" || (gate.fast && !gate.canTrade);
  const mutationReason = gate.fast && !gate.canTrade
    ? `Syncing... ${gate.reason ?? "connecting"}`
    : "Switching profile…";
  /** No account snapshot yet — ghost rows, never an empty table. */
  const waiting = live && !liveReady && liveAcc.fetchedAt == null;

  const posRows = computePosRows(positions, live, lastOf);
  // Optimistic fill markers for symbols with no confirmed position yet.
  const pendingPosRows: PosRow[] = pendingFills
    .filter((p) => !positions.some((q) => q.symbol === p.symbol))
    .map((p) => {
      const last = lastOf(p.symbol);
      const qty = Math.abs(p.qty);
      return {
        id: `pending-${p.symbol}`,
        symbol: p.symbol,
        side: p.side === "buy" ? "long" : "short",
        entry: last,
        qty,
        tp: null,
        sl: null,
        liq: null,
        leverage: 1,
        last,
        pnl: 0,
        notional: qty * last,
        margin: 0,
        pending: true,
      };
    });
  const allPosRows = [...posRows, ...pendingPosRows];
  const ordRows = [
    ...pendingOrders.map((p) => ({
      id: p.clientOrderId,
      symbol: p.symbol,
      side: p.side,
      type: p.type as string,
      qty: p.qty,
      price: p.price,
      pending: true,
    })),
    ...orders.map((o) => ({
      id: o.id,
      symbol: o.symbol,
      side: o.side as "buy" | "sell",
      type: o.type as string,
      qty: o.qty,
      price: o.price,
      pending: false,
    })),
  ];

  // Performance stays on the confirmed fill feed (FIFO round-trips).
  const perfRows: OrderHistoryEntry[] = live
    ? liveFills.map((f) => ({
        id: `${f.ts}-${f.symbol}-${f.side}-${f.qty}-${f.price}`,
        time: f.ts,
        closingTime: f.ts,
        symbol: f.symbol,
        side: f.side,
        type: "market" as const,
        qty: f.qty,
        price: f.price,
        limitPrice: null,
        stopPrice: null,
        fillPrice: f.price,
        status: "filled" as const,
      }))
    : [];

  const historyOrders = history ? mapHistoryOrders(history.orders) : [];
  const historyIncome: HistoryIncomeDto[] = history?.income ?? [];
  const tabTitle = PANEL_TAB_TITLE[tab as keyof typeof PANEL_TAB_TITLE] ?? "Positions";
  const tabCount =
    tab === "positions"
      ? `${allPosRows.length} open`
      : tab === "orders"
        ? `${ordRows.length} working`
        : tab === "orderHistory"
          ? `${historyOrders.length} orders`
          : tab === "balanceHistory"
            ? `${historyIncome.length} entries`
            : "";

  const historyBody = historyLoading && !history ? (
    <PanelWaiting label="Loading account history" rows={6} className="px-3 py-2" />
  ) : historyFailed && !history ? (
    <PanelFailed
      text="Could not load account history."
      detail="The server did not return the stored order and balance records."
      onRetry={() => setHistoryReload((n) => n + 1)}
    />
  ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--maws-panel)]">
      <div className="flex h-[34px] shrink-0 items-center gap-3 border-b border-(--app-border) pl-3 pr-1">
        <div className="flex shrink-0 items-baseline gap-2">
          <span className="text-[length:var(--app-fs-12)] font-semibold text-(--app-text)">{tabTitle}</span>
          {tabCount ? <span className="text-[length:var(--app-fs-11)] text-(--app-muted)">{tabCount}</span> : null}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-[4px] text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
            title="Expand to half screen"
            onClick={(event) => {
              const section = event.currentTarget.closest<HTMLElement>("section");
              const parentHeight = section?.parentElement?.clientHeight || window.innerHeight;
              const next = section?.nextElementSibling;
              const replayHeight = next instanceof HTMLElement ? next.offsetHeight : 0;
              const available = Math.max(160, parentHeight - replayHeight);
              const shell = section?.closest<HTMLElement>("[data-app-shell]");
              const applicationHeight = shell?.clientHeight || window.innerHeight;
              setBottomHeight(Math.min(available, Math.round(applicationHeight / 2)));
            }}
          >
            <Maximize2 size={13} />
          </button>
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-[4px] text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
            title="Collapse"
            onClick={() => setBottomOpen(false)}
          >
            <ChevronsDown size={14} />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto" data-density={rowDensity}>
        {tab === "positions" ? (
          waiting ? (
            <PanelWaiting label="Loading your account" rows={6} className="px-3 py-2" />
          ) : allPosRows.length === 0 ? (
            <PanelEmpty
              text="No open positions right now."
              hint="Open a trade and it will show up here."
            />
          ) : (
            <PositionsTable rows={allPosRows} live={live} mutationBlocked={mutationBlocked} mutationReason={mutationReason} />
          )
        ) : null}

        {tab === "orders" ? (
          waiting ? (
            <PanelWaiting label="Loading your account" rows={5} className="px-3 py-2" />
          ) : ordRows.length === 0 ? (
            <PanelEmpty
              text="No working orders right now."
              hint="Limit and stop orders stay here until they fill."
            />
          ) : (
            <OrdersTable rows={ordRows} mutationBlocked={mutationBlocked} mutationReason={mutationReason} />
          )
        ) : null}

        {tab === "orderHistory" ? (
          waiting ? (
            <PanelWaiting label="Loading your account" rows={6} className="px-3 py-2" />
          ) : historyBody ? (
            historyBody
          ) : historyOrders.length === 0 ? (
            <PanelEmpty text="No order history yet." hint="Filled and cancelled exchange orders appear here." />
          ) : (
            <OrderHistoryTab
              orders={historyOrders}
              stampTz={stampTz}
              filter={orderFilter}
              onFilter={setOrderFilter}
              onRefresh={() => setHistoryReload((n) => n + 1)}
              refreshing={historyLoading}
            />
          )
        ) : null}

        {tab === "balanceHistory" ? (
          waiting ? (
            <PanelWaiting label="Loading your account" rows={6} className="px-3 py-2" />
          ) : historyBody ? (
            historyBody
          ) : historyIncome.length === 0 ? (
            <PanelEmpty
              text="No balance history yet."
              hint="Realized P&L, commission and funding rows appear here after your first fill."
            />
          ) : (
            <BalanceHistoryTab
              income={historyIncome}
              stampTz={stampTz}
              onRefresh={() => setHistoryReload((n) => n + 1)}
              refreshing={historyLoading}
            />
          )
        ) : null}

        {tab === "performance" ? (
          <PerformancePanel histRows={perfRows} waiting={waiting} />
        ) : null}
      </div>
    </div>
  );
}
