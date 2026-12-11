/**
 * Folding minute columns into chart bars, and coverage.
 *
 * The chart's bars carry their own UTC-2026 open time (seconds); every app
 * timeframe divides a UTC minute evenly, so a bar's minute columns are exactly
 * the columns whose minute is inside `[barOpen, barOpen + barSeconds)`. No
 * other boundary logic exists here: whatever the chart calls a bar is the bar.
 *
 * Coverage compares the recorded volume with the kline's own volume for the
 * same bar (Binance klines: `v` is base-asset volume —
 * https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Kline-Candlestick-Data).
 * A bar is COMPLETE only at 99 % or more; below that it is drawn as partial, so
 * a half-filled bar never reads as a finished one.
 */
import type { FootprintCell } from "./model";
import type { FootprintGrid } from "./grid";
import { rowLowerUnits } from "./grid";
import { unitsToPrice, unitsToText } from "./tick";

/** Bars at or above this recorded/kline ratio are complete. */
export const COVERAGE_COMPLETE_RATIO = 0.99;

export type FootprintBarRow = {
  /** Display-row index (see grid.multiple). */
  row: number;
  /** Lower edge of the row, as a price (for labels). */
  price: number;
  buy: number;
  sell: number;
  total: number;
  delta: number;
};

export type FootprintBarData = {
  /** Chart bar open time, seconds. */
  time: number;
  rows: FootprintBarRow[];
  buy: number;
  sell: number;
  volume: number;
  delta: number;
  /** Busiest display row (ties: lower price) — undefined for an empty bar. */
  busiestRow: number | null;
  /** Recorded volume / kline volume, or null when the kline volume is unknown. */
  coverage: number | null;
  partial: boolean;
};

/** Fold base-grid rows into display rows (an integer multiple of the base). */
export function toDisplayRows(
  rows: ReadonlyMap<number, FootprintCell>,
  grid: FootprintGrid,
): Array<{ row: number; buy: number; sell: number; total: number; delta: number }> {
  const out = new Map<number, { row: number; buy: number; sell: number }>();
  const multiple = grid.multiple;
  for (const [baseRow, cell] of rows) {
    const row = Math.floor(baseRow / multiple);
    const into = out.get(row);
    if (into) {
      into.buy += cell.buy;
      into.sell += cell.sell;
    } else {
      out.set(row, { row, buy: cell.buy, sell: cell.sell });
    }
  }
  return [...out.values()]
    .map((cell) => ({
      ...cell,
      total: cell.buy + cell.sell,
      delta: cell.buy - cell.sell,
    }))
    .sort((a, b) => a.row - b.row);
}

/** One display row's totals, without a price (see `rowPrice`). */
export type FootprintDisplayRow = {
  row: number;
  buy: number;
  sell: number;
  total: number;
  delta: number;
};

/**
 * Group a payload's BASE-grid rows into display rows of `multiple` base rows.
 *
 * The engine always records and pushes base rows (multiple 1), because the grid
 * is stored with the data and must never migrate. The layer chooses its display
 * multiple from the visible price range, so this is the one conversion between
 * the two — layout and the hover tooltip both read its output.
 */
export function foldBaseRows(
  rows: ReadonlyArray<readonly [number, number, number]>,
  multiple: number,
): FootprintDisplayRow[] {
  const step = Number.isFinite(multiple) && multiple >= 1 ? Math.floor(multiple) : 1;
  const out = new Map<number, { row: number; buy: number; sell: number }>();
  for (const [baseRow, buy, sell] of rows) {
    const row = Math.floor(baseRow / step);
    const into = out.get(row);
    if (into) {
      into.buy += buy;
      into.sell += sell;
    } else {
      out.set(row, { row, buy, sell });
    }
  }
  return [...out.values()]
    .map((cell) => ({ ...cell, total: cell.buy + cell.sell, delta: cell.buy - cell.sell }))
    .sort((a, b) => a.row - b.row);
}

/** A display row's lower price. */
export function rowPrice(row: number, grid: FootprintGrid): number {
  return unitsToPrice(rowLowerUnits(row, grid), grid.digits);
}

/** Label for a display row's lower edge, as exact decimal text. */
export function rowPriceText(row: number, grid: FootprintGrid): string {
  return unitsToText(rowLowerUnits(row, grid), grid.digits);
}

/** Recorded / kline volume, clamped to [0, 1.5] and null when unknowable. */
export function coverageRatio(recordedVolume: number, klineVolume: number | undefined): number | null {
  if (!Number.isFinite(recordedVolume)) return null;
  if (klineVolume == null || !Number.isFinite(klineVolume) || klineVolume <= 0) return null;
  return Math.min(1.5, Math.max(0, recordedVolume / klineVolume));
}

/** A bar is partial unless the recording covers at least 99 % of the kline. */
export function isPartialCoverage(coverage: number | null): boolean {
  return coverage == null ? true : coverage < COVERAGE_COMPLETE_RATIO;
}

/** Busiest display row of a row list; ties go to the LOWER price. */
export function busiestRowOf(
  rows: ReadonlyArray<{ row: number; total: number }>,
): { row: number; total: number } | null {
  let best: { row: number; total: number } | null = null;
  for (const row of rows) {
    if (!best || row.total > best.total || (row.total === best.total && row.row < best.row)) {
      best = { row: row.row, total: row.total };
    }
  }
  return best;
}
