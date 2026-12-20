/**
 * Quantity and clock formatting for the order-flow views.
 *
 * `Intl` formatters are expensive to build; the tape paints on every frame of
 * new trades, so they are memoized per shape (the same cache the chart's price
 * formatter uses). All times are rendered in the chart's own timezone.
 */
import { timezoneIana } from "@/lib/timezone";
import type {
  LiquidationWindowKey,
  LiquidationWindowTotal,
} from "./liquidation-model";

const qtyFormatters = new Map<string, Intl.NumberFormat>();

function qtyFormatter(minimumFractionDigits: number, maximumFractionDigits: number) {
  const key = `${minimumFractionDigits}:${maximumFractionDigits}`;
  let formatter = qtyFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      minimumFractionDigits,
      maximumFractionDigits,
    });
    qtyFormatters.set(key, formatter);
  }
  return formatter;
}

/** Contract quantity: small sizes keep 4 decimals, large ones group. */
export function formatTradeQty(qty: number): string {
  if (!Number.isFinite(qty) || qty <= 0) return "—";
  if (qty >= 10_000) return qtyFormatter(0, 0).format(qty);
  if (qty >= 100) return qtyFormatter(0, 2).format(qty);
  if (qty >= 1) return qtyFormatter(0, 3).format(qty);
  return qtyFormatter(2, 4).format(qty);
}

/** Rolling volume totals: 12.3K / 1.20M so a header never grows. */
export function formatVolumeTotal(qty: number): string {
  if (!Number.isFinite(qty) || qty === 0) return "0";
  const abs = Math.abs(qty);
  if (abs >= 1_000_000) return `${(qty / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(qty / 1_000).toFixed(1)}K`;
  if (abs >= 100) return qty.toFixed(0);
  return qty.toFixed(2);
}

/** Compact USD notional for liquidation summary cards. */
export function formatNotionalUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0";
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(0)}`;
}

function formatLiquidationCount(count: number): string {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  return qtyFormatter(0, 0).format(safeCount);
}

/** Hover tooltip for a liquidation summary window card. */
export function formatLiquidationSummaryTooltip(
  windowKey: LiquidationWindowKey,
  total: LiquidationWindowTotal,
): string {
  const longNoun = total.longCount === 1 ? "long" : "longs";
  const shortNoun = total.shortCount === 1 ? "short" : "shorts";
  return `${formatLiquidationCount(total.longCount)} ${longNoun} and ${formatLiquidationCount(total.shortCount)} ${shortNoun} closed out in the last ${windowKey}`;
}

const clockFormatters = new Map<string, Intl.DateTimeFormat>();

function clockFormatter(timezone: string): Intl.DateTimeFormat {
  const zone = timezoneIana(timezone);
  let formatter = clockFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    });
    clockFormatters.set(zone, formatter);
  }
  return formatter;
}

/** h:mm:ss in the chart's timezone, without a leading hour zero or day period. */
export function formatTradeClock(timeMs: number, timezone: string): string {
  if (!Number.isFinite(timeMs) || timeMs <= 0) return "--:--:--";
  return clockFormatter(timezone)
    .formatToParts(new Date(timeMs))
    .filter((part) => part.type !== "dayPeriod")
    .map((part) => part.value)
    .join("")
    .trim();
}

/** Signed quantity for delta/CVD: always an explicit sign (+0.00 / -1.23). */
export function formatSignedQty(value: number): string {
  const finite = Number.isFinite(value) ? value : 0;
  const formatted = formatVolumeTotal(Math.abs(finite));
  return finite < 0 ? `-${formatted}` : `+${formatted}`;
}

/** "12s ago" / "2m ago" for a staleness readout. */
export function formatAge(ageMs: number | null): string {
  if (ageMs == null) return "—";
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

const domPriceFormatters = new Map<number, Intl.NumberFormat>();

/** Comma-grouped price at `decimals` places so DOM ladder rows stay aligned. */
export function formatDomPrice(price: number, decimals: number): string {
  if (!Number.isFinite(price)) return "—";
  const digits = Math.max(0, Math.min(8, Math.trunc(decimals)));
  let formatter = domPriceFormatters.get(digits);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    domPriceFormatters.set(digits, formatter);
  }
  return formatter.format(price);
}

/** Compact DOM ladder cell size (e.g. 1.33M, 302K, 7.1K, 486, 0.250). */
export function formatDomSize(value: number, unit: "usd" | "base" = "usd"): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${Math.round(value / 1_000)}K`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  if (abs >= 100) return value.toFixed(0);
  if (abs >= 10) return value.toFixed(1);
  if (abs >= 1) return value.toFixed(unit === "usd" ? 0 : 2);
  return unit === "usd" ? value.toFixed(0) : value.toFixed(3);
}

/** Spread as a percent of mid price, in fixed decimals (never exponent form). */
export function formatSpreadPct(spread: number | null, mid: number | null): string {
  if (
    spread == null ||
    mid == null ||
    !Number.isFinite(spread) ||
    !Number.isFinite(mid) ||
    mid <= 0 ||
    spread < 0
  ) {
    return "—";
  }
  const pct = (spread / mid) * 100;
  if (pct === 0) return "0%";
  const decimals = pct >= 1 ? 2 : pct >= 0.01 ? 3 : pct >= 0.0001 ? 4 : 7;
  return `${pct.toFixed(decimals)}%`;
}

/** Signed compact DOM size for PULL/STACK and session delta (+403K / -136K). */
export function formatDomSignedSize(value: number, unit: "usd" | "base" = "usd"): string {
  if (!Number.isFinite(value) || value === 0) return "+0";
  const abs = Math.abs(value);
  const formatted = formatDomSize(abs, unit);
  return value < 0 ? `-${formatted}` : `+${formatted}`;
}
