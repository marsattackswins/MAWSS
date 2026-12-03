/**
 * Quantity and clock formatting for the order-flow views.
 *
 * `Intl` formatters are expensive to build; the tape paints on every frame of
 * new trades, so they are memoized per shape (the same cache the chart's price
 * formatter uses). All times are rendered in the chart's own timezone.
 */
import { timezoneIana } from "@/lib/timezone";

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

const clockFormatters = new Map<string, Intl.DateTimeFormat>();

function clockFormatter(timezone: string): Intl.DateTimeFormat {
  const zone = timezoneIana(timezone);
  let formatter = clockFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    clockFormatters.set(zone, formatter);
  }
  return formatter;
}

/** HH:MM:SS in the chart's timezone. */
export function formatTradeClock(timeMs: number, timezone: string): string {
  if (!Number.isFinite(timeMs) || timeMs <= 0) return "--:--:--";
  return clockFormatter(timezone).format(new Date(timeMs));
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
