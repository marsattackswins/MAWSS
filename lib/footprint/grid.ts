/**
 * The footprint price grid.
 *
 * One symbol owns ONE base row size for the whole session. It is chosen the
 * first time data exists as a multiple of the exchange tick near
 * `price × 1e-5`, and it is stored with the data: later frames never re-derive
 * it, so a recorded column can never migrate between rows.
 *
 * Coarser views multiply that base by an integer, and every visible bar shares
 * ONE display grid anchored at zero ticks, so row N means the same price in
 * every column of the chart.
 *
 * Sources: `PRICE_FILTER.tickSize`
 * (https://developers.binance.com/docs/derivatives/usds-margined-futures/common-definition)
 * and the aggregate-trade payload's decimal price strings
 * (https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List).
 */
import { priceToUnits, tickDigits, tickUnits } from "./tick";

/** Nice row-size mantissas in tick units — 1, 2, 2.5 and 5 × 10^k. */
const MANTISSAS = [1, 2, 2.5, 5] as const;
/** Target row height relative to price, before the tick floor is applied. */
export const ROW_TARGET_RATIO = 1e-5;
/** Hard bounds on the chosen base row, in ticks. */
export const MIN_BASE_ROW_TICKS = 1;
export const MAX_BASE_ROW_TICKS = 100_000_000;

export type FootprintGrid = {
  /** Decimals of the tick (also the decimals of every row edge). */
  digits: number;
  /** One tick, in units of 10^-digits. */
  tickUnits: number;
  /** Base row height in ticks (a multiple of `tickUnits`). */
  rowTicks: number;
  /** Display multiple of the base row (1 = base rows). */
  multiple: number;
  /** How many base rows one display row holds, in ticks. */
  readonly displayTicks: number;
};

/** Round a positive tick count up to the next 1 / 2 / 2.5 / 5 × 10^k. */
export function niceTicksAtOrAbove(target: number): number {
  if (!Number.isFinite(target) || target <= 0) return 1;
  const targetInt = Math.ceil(target);
  let power = 1;
  for (;;) {
    for (const m of MANTISSAS) {
      const candidate = Math.round(m * power);
      if (candidate >= targetInt) return candidate;
    }
    power *= 10;
  }
}

/**
 * The base row size for a symbol, in ticks. Never finer than one tick, never
 * coarser than the hard cap, and always a whole multiple of the tick.
 */
export function chooseBaseRowTicks(tick: string | number, referencePrice: number): number {
  const digits = tickDigits(tick);
  const one = tickUnits(tick, digits);
  const priceUnits = priceToUnits(referencePrice, digits);
  const targetTicks =
    priceUnits == null ? one : Math.max(one, (priceUnits * ROW_TARGET_RATIO) / one);
  const nice = niceTicksAtOrAbove(targetTicks / one) * one;
  const bounded = Math.max(one, Math.min(nice, Math.max(one, MAX_BASE_ROW_TICKS)));
  return Math.max(MIN_BASE_ROW_TICKS * one, bounded);
}

/** A grid from tick + chosen base rows. `multiple` must be a positive integer. */
export function makeGrid(tick: string | number, rowTicks: number, multiple = 1): FootprintGrid {
  const digits = tickDigits(tick);
  const one = tickUnits(tick, digits);
  const safeRow = Math.max(one, Math.round(rowTicks));
  const safeMultiple = Number.isFinite(multiple) && multiple >= 1 ? Math.floor(multiple) : 1;
  return {
    digits,
    tickUnits: one,
    rowTicks: safeRow,
    multiple: safeMultiple,
    get displayTicks(): number {
      return safeRow * safeMultiple;
    },
  };
}

/** Price-row index on the display grid — integer floor division, positive prices only. */
export function rowIndexForUnits(units: number, grid: FootprintGrid): number {
  const step = grid.rowTicks * grid.multiple;
  return Math.floor(units / step);
}

/** Lower edge of a display row, in integer units. */
export function rowLowerUnits(index: number, grid: FootprintGrid): number {
  return index * grid.rowTicks * grid.multiple;
}

/** Lower edge of a BASE row, in integer units (a recorded column's own rows). */
export function baseRowLowerUnits(index: number, grid: FootprintGrid): number {
  return index * grid.rowTicks;
}

/** Base-row index of a display row's lower edge. */
export function displayRowBaseIndex(index: number, grid: FootprintGrid): number {
  return index * grid.multiple;
}

/**
 * Smallest integer multiple of the base row that keeps a display row at least
 * `minPx` tall over the given price span. Bar-independent: one grid per view.
 */
export function multipleForRange(
  rangeUnits: number,
  plotHeightPx: number,
  grid: FootprintGrid,
  minPx: number,
): number {
  const stepPxPerBaseRow = plotHeightPx / Math.max(1, rangeUnits);
  const baseRowPx = stepPxPerBaseRow * grid.rowTicks;
  if (!Number.isFinite(baseRowPx) || baseRowPx <= 0) return 1;
  const wanted = minPx > 0 ? Math.max(1, Math.ceil(minPx / baseRowPx)) : 1;
  return Math.min(4096, Math.floor(wanted));
}

/** Number of display rows that cover a price span, for bounds/allocations. */
export function rowsAcross(rangeUnits: number, grid: FootprintGrid): number {
  const step = grid.rowTicks * grid.multiple;
  return Math.max(1, Math.ceil(rangeUnits / step));
}
