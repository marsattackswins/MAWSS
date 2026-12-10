/**
 * Exact price ⇄ tick index arithmetic for the footprint grid.
 *
 * Every price that reaches the grid is converted to an INTEGER number of ticks
 * first, and every price-row index is integer floor division on those ticks.
 * Floats never key a map: 0.1 + 0.2 style drift would silently split one row
 * into two.
 *
 * Sources (Binance USDⓈ-M futures docs):
 * - Exchange filters, `PRICE_FILTER.tickSize` — the smallest price increment
 *   (https://developers.binance.com/docs/derivatives/usds-margined-futures/common-definition):
 *   a chart row is never finer than one tick.
 * - Compressed/Aggregate Trades List (`GET /fapi/v1/aggTrades`) — prices and
 *   quantities are decimal STRINGS in the payload
 *   (https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List).
 */

/** Decimal places in a tick string ("0.0001" → 4, "1" → 0). */
export function tickDigits(tick: string | number): number {
  const text = typeof tick === "number" ? String(tick) : String(tick ?? "").trim();
  if (!text) return 0;
  const exp = /e-(\d+)$/i.exec(text);
  if (exp) {
    const mantissaFrac = /\.(\d+)/.exec(text.split(/e-/i)[0] ?? "");
    return Math.min(8, Number(exp[1]) + (mantissaFrac ? mantissaFrac[1].length : 0));
  }
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : Math.min(8, text.length - dot - 1);
}

/** One tick as an integer count of the smallest decimal unit. */
export function tickUnits(tick: string | number, digits = tickDigits(tick)): number {
  const units = decimalToUnits(String(tick), digits);
  return units != null && units > 0 ? units : 1;
}

/** Parse a decimal string ("60000.10") into integer units at `digits`. */
export function decimalToUnits(text: string, digits: number): number | null {
  const match = /^\s*(-?)(\d+)(?:\.(\d+))?\s*$/.exec(String(text));
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const whole = Number(match[2]);
  const fracText = (match[3] ?? "").padEnd(digits, "0").slice(0, digits);
  const frac = fracText ? Number(fracText) : 0;
  const units = whole * 10 ** digits + frac;
  return Number.isSafeInteger(units) ? sign * units : null;
}

/** Integer units at `digits` from a JS number, via its decimal text (never a float multiply). */
export function priceToUnits(price: number | string, digits: number): number | null {
  if (typeof price === "number") {
    if (!Number.isFinite(price) || price < 0) return null;
    return decimalToUnits(price.toFixed(Math.min(8, Math.max(0, digits))), digits);
  }
  return decimalToUnits(price, digits);
}

/** Integer units back to a price number (for labels — never for a key). */
export function unitsToPrice(units: number, digits: number): number {
  return units / 10 ** digits;
}

/** Format integer units at `digits` with exactly `digits` decimals. */
export function unitsToText(units: number, digits: number): string {
  const sign = units < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(units));
  if (digits <= 0) return `${sign}${abs}`;
  const factor = 10 ** digits;
  const whole = Math.floor(abs / factor);
  const frac = String(abs - whole * factor).padStart(digits, "0");
  return `${sign}${whole}.${frac}`;
}
