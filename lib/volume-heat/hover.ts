/**
 * Hover readout for Volume Heat.
 *
 * The crosshair gives a bar index and a price; from the grid the layer already
 * painted, this module answers "how much volume does this cell represent". It
 * reads the SAME grid the pixels came from, so the number under the cursor and
 * the colour under the cursor can never disagree — the bug the first version
 * would have had if it recomputed on hover with different settings.
 *
 * Everything here is pure: the layer does the pointer→bar/price conversion and
 * owns the DOM tooltip.
 */
import {
  formatHeatVolume,
  heatRowForPrice,
  type HeatGrid,
  type HeatMode,
} from "./model";

export type HeatHover = {
  barIndex: number;
  price: number;
  /** Price band of the hovered row. */
  rowLow: number;
  rowHigh: number;
  /** Raw cell volume at the cursor (approximation). */
  value: number;
  /** The bar's total volume (all rows). */
  barTotal: number;
  /** Share of the bar's volume in the hovered band, 0–1. */
  share: number;
  mode: HeatMode;
};

export type HeatHoverInput = {
  grid: HeatGrid;
  /** Global bar index under the cursor. */
  barIndex: number;
  /** First bar of the painted run (grid column 0). */
  firstBar: number;
  price: number;
};

/** The hovered cell, or null when the cursor sits outside the painted run. */
export function heatHoverFromGrid(input: HeatHoverInput): HeatHover | null {
  const { grid, barIndex, firstBar, price } = input;
  if (grid.mode === "bar") {
    const column = barIndex - firstBar;
    if (column < 0 || column >= grid.columnTotals.length) return null;
    const value = grid.columnTotals[column] ?? 0;
    return {
      barIndex,
      price,
      rowLow: 0,
      rowHigh: 0,
      value,
      barTotal: value,
      share: value > 0 ? 1 : 0,
      mode: "bar",
    };
  }
  const rows = grid.rows;
  if (rows < 1 || grid.rowEdges.length < 2) return null;
  const row = heatRowForPrice(price, grid.rowEdges);
  const rowLow = grid.rowEdges[row] ?? 0;
  const rowHigh = grid.rowEdges[row + 1] ?? rowLow;
  if (grid.mode === "price") {
    const value = grid.values[row] ?? 0;
    return {
      barIndex,
      price,
      rowLow,
      rowHigh,
      value,
      barTotal: grid.columnTotals[0] ?? 0,
      share: (grid.columnTotals[0] ?? 0) > 0 ? value / (grid.columnTotals[0] ?? 1) : 0,
      mode: "price",
    };
  }
  const column = barIndex - firstBar;
  if (column < 0 || column >= grid.cols) return null;
  const value = grid.values[column * rows + row] ?? 0;
  const barTotal = grid.columnTotals[column] ?? 0;
  return {
    barIndex,
    price,
    rowLow,
    rowHigh,
    value,
    barTotal,
    share: barTotal > 0 ? value / barTotal : 0,
    mode: "grid",
  };
}

/** Price formatting for the tooltip: thousands separators, sane decimals. */
export function formatHeatPrice(price: number): string {
  if (!Number.isFinite(price)) return "—";
  const abs = Math.abs(price);
  const digits = abs >= 1000 ? 1 : abs >= 1 ? 2 : 4;
  const [int, frac] = price.toFixed(digits).split(".");
  const grouped = (int ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${grouped}.${frac}` : grouped;
}

/**
 * The tooltip's text lines. The last line is the approximation caveat, always —
 * the number is derived from candle volume, never from a tape.
 */
export function heatHoverLines(hover: HeatHover): string[] {
  const volume = `≈ ${formatHeatVolume(hover.value)}`;
  if (hover.mode === "bar") {
    return [
      `${volume} vol · this bar`,
      `bar total, all prices`,
      "approximation from candle volume",
    ];
  }
  const band = `${formatHeatPrice(hover.rowLow)}–${formatHeatPrice(hover.rowHigh)}`;
  const share = `${Math.round(hover.share * 100)}% of the bar`;
  return [
    hover.mode === "price" ? `${volume} vol in this band` : `${volume} vol @ ${formatHeatPrice(hover.price)}`,
    `${band} · ${hover.mode === "price" ? `${share} of the visible range` : share}`,
    "approximation from candle volume",
  ];
}
