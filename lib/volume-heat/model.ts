/**
 * Volume Heat — approximate volume-at-price for the bars the chart already holds.
 *
 * A candle is one aggregate: Binance publishes a single volume for the whole
 * bar (Kline/Candlestick Streams,
 * https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Kline-Candlestick-Streams),
 * not the prints inside it. So every cell this module produces is an
 * approximation: a bar's volume is spread uniformly across its high–low range.
 * The UI says so ("approximation from candle volume") and so does
 * docs/VERIFICATION_STATUS.md.
 *
 * No request is made here — the bars come from the chart itself.
 */

export type HeatMode = "grid" | "price" | "bar";
export type HeatScale = "linear" | "log";
/**
 * `sequential` is the chromatic default (cool → warm). `accent`, `bull` and
 * `bear` are the single-hue ramps; `colorblind` is the monotonic-lightness
 * blue→yellow walk. Persisted ids stay valid — no key was renamed.
 */
export type HeatRampId = "sequential" | "accent" | "bull" | "bear" | "colorblind";

/** How many discrete colour steps the ramp paints (and the legend shows). */
export const HEAT_RAMP_STEPS = 5;

/** The coldest step still paints at this fraction of the opacity ceiling. */
export const HEAT_STEP_ALPHA_FLOOR = 0.65;

export type HeatBar = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type HeatSettings = {
  mode: HeatMode;
  /** 0–100, how strongly the busiest cells read. */
  intensity: number;
  /** Percent of alpha for the busiest cell; hard-capped at HEAT_OPACITY_CAP. */
  opacity: number;
  /** Normalisation percentile (95th by default). */
  percentile: number;
  logScale: boolean;
  /**
   * Gamma on the normalised value. 1 = linear; above 1 pushes the mid range
   * toward the cool end so a few hot bars stop flattening everything else.
   */
  stretch: number;
  /** Fixed cell height in CSS px; 0 = auto. */
  cellSize: number;
  ramp: HeatRampId;
};

/**
 * The opacity ceiling. Above this the heat starts competing with the candles
 * and the drawings behind/over it, which the panel must never do.
 */
export const HEAT_OPACITY_CAP = 35;

export const HEAT_DEFAULTS: HeatSettings = {
  mode: "grid",
  intensity: 100,
  opacity: 30,
  percentile: 95,
  logScale: false,
  stretch: 1.8,
  cellSize: 0,
  ramp: "sequential",
};

/** Stretch bounds (a gamma, not a free number: outside this it stops reading). */
export const HEAT_STRETCH_MIN = 0.6;
export const HEAT_STRETCH_MAX = 2.5;

/**
 * The default gamma. Chosen by measurement, not taste: on a day of realistic
 * 1m volume — quiet bars, spikes and a trend — linear normalisation put 38.5 %
 * of the cells in the top three steps, which is the "everything is hot" failure.
 * 1.8 lands the three modes at ≤ 30 % (see tests/unit/volume-heat.test.ts).
 */
export const HEAT_DEFAULT_STRETCH = 1.8;

export function clampHeatStretch(stretch: number): number {
  if (!Number.isFinite(stretch)) return HEAT_DEFAULTS.stretch;
  return Math.min(HEAT_STRETCH_MAX, Math.max(HEAT_STRETCH_MIN, stretch));
}

/** Clamp a raw opacity to the hard cap (never trust a persisted value). */
export function clampHeatOpacity(opacity: number): number {
  if (!Number.isFinite(opacity)) return HEAT_DEFAULTS.opacity;
  return Math.min(HEAT_OPACITY_CAP, Math.max(0, opacity));
}

export function clampHeatIntensity(intensity: number): number {
  if (!Number.isFinite(intensity)) return HEAT_DEFAULTS.intensity;
  return Math.min(100, Math.max(0, intensity));
}

function positiveInt(value: number, fallback: number): number {
  const n = Math.trunc(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Row boundaries for a price window, from the low edge upward.
 *
 * Linear: equal price steps. Log: equal *ratio* steps, so each pixel band is
 * the same multiplicative move — that is what makes a log axis read evenly.
 * A degenerate window (high === low) collapses to one repeated edge, and
 * `distributeBarVolume` then puts everything in the single usable row.
 */
export function heatRowEdges(
  low: number,
  high: number,
  rows: number,
  scale: HeatScale,
): number[] {
  const n = Math.max(1, Math.trunc(rows));
  const lo = Math.min(low, high);
  const hi = Math.max(low, high);
  if (scale === "log" && lo > 0 && hi > lo) {
    const a = Math.log(lo);
    const b = Math.log(hi);
    return Array.from({ length: n + 1 }, (_, i) => Math.exp(a + ((b - a) * i) / n));
  }
  if (!(hi > lo)) return Array.from({ length: n + 1 }, () => lo);
  return Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n);
}

/** The row that holds `price` inside `edges`, clamped to the window. */
export function heatRowForPrice(price: number, edges: readonly number[]): number {
  const rows = edges.length - 1;
  if (rows <= 0) return 0;
  const lo = Math.min(edges[0], edges[rows]);
  const hi = Math.max(edges[0], edges[rows]);
  if (price <= lo) {
    // Edges ascend (linear or log), so row 0 is the lowest band.
    return edges[0] <= edges[rows] ? 0 : rows - 1;
  }
  if (price >= hi) return edges[0] <= edges[rows] ? rows - 1 : 0;
  for (let i = 0; i < rows; i += 1) {
    const a = Math.min(edges[i], edges[i + 1]);
    const b = Math.max(edges[i], edges[i + 1]);
    if (price >= a && price <= b) return i;
  }
  return rows - 1;
}

/**
 * Spread one bar's volume over the price rows.
 *
 * The result sums EXACTLY to the bar's volume (the last filled row absorbs the
 * floating-point remainder), which is the property the tests pin: heat may be
 * approximate in its shape, never in its total.
 *
 * - zero-range bar (high === low): all of it lands in the one row holding the price;
 * - huge wick: uniform across the range, so the wick carries the same share per
 *   price band as the body does;
 * - bar outside the window: clamped to the nearest edge row instead of dropped.
 */
export function distributeBarVolume(
  bar: HeatBar,
  edges: readonly number[],
  scale: HeatScale,
): number[] {
  const rows = edges.length - 1;
  const out: number[] = rows > 0 ? new Array(rows).fill(0) : [];
  if (rows < 1) return out;
  const volume = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0;
  if (volume === 0) return out;

  const lo = Math.min(bar.low, bar.high);
  const hi = Math.max(bar.low, bar.high);
  const fwd = (x: number) => (scale === "log" && x > 0 ? Math.log(x) : x);
  const loT = fwd(lo);
  const hiT = fwd(hi);

  if (!(hiT > loT) || !Number.isFinite(loT) || !Number.isFinite(hiT)) {
    out[heatRowForPrice(lo, edges)] = volume;
    return out;
  }

  const cumulative = new Array<number>(rows + 1).fill(0);
  for (let i = 0; i < rows; i += 1) {
    const a = fwd(edges[i]);
    const b = fwd(edges[i + 1]);
    const rowLo = Math.min(a, b);
    const rowHi = Math.max(a, b);
    const overlap = Math.max(0, Math.min(hiT, rowHi) - Math.max(loT, rowLo));
    cumulative[i + 1] = cumulative[i] + overlap;
  }

  const total = cumulative[rows] ?? 0;
  if (!(total > 0) || !Number.isFinite(total)) {
    out[heatRowForPrice((lo + hi) / 2, edges)] = volume;
    return out;
  }

  let allocated = 0;
  let last = -1;
  for (let i = 0; i < rows; i += 1) {
    const value = (volume * (cumulative[i + 1] - cumulative[i])) / total;
    if (value > 0) last = i;
    out[i] = value;
    allocated += value;
  }
  if (last >= 0) out[last] += volume - allocated;
  return out;
}

export type HeatGrid = {
  mode: HeatMode;
  rows: number;
  cols: number;
  /** Row boundaries, low edge first. */
  rowEdges: number[];
  /**
   * Raw (un-normalised) cell volumes, column-major: [col * rows + row].
   * `grid` and `price` modes fill this; `bar` mode leaves it empty and uses
   * `columnTotals` instead.
   */
  values: Float64Array;
  /** Volume per column (per bar) — what `bar` mode tints. */
  columnTotals: Float64Array;
};

export type BuildHeatGridOptions = {
  mode: HeatMode;
  rows: number;
  low: number;
  high: number;
  scale: HeatScale;
};

/**
 * Build the volume grid for one visible run of bars.
 *
 * - `grid`: one column per bar, distributed over the bar's own range;
 * - `price`: one column for the whole window, summed by price (volume-at-price);
 * - `bar`: no price rows — a per-bar total for the bar tint.
 */
export function buildHeatGrid(
  bars: readonly HeatBar[],
  options: BuildHeatGridOptions,
): HeatGrid {
  const rows = Math.max(1, positiveInt(options.rows, 1));
  const rowEdges = heatRowEdges(options.low, options.high, rows, options.scale);
  const scale = options.scale;

  if (options.mode === "bar") {
    const columnTotals = new Float64Array(bars.length);
    bars.forEach((bar, col) => {
      columnTotals[col] = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0;
    });
    return { mode: "bar", rows: 0, cols: bars.length, rowEdges: [], values: new Float64Array(0), columnTotals };
  }

  if (options.mode === "price") {
    const values = new Float64Array(rows);
    for (const bar of bars) {
      const cells = distributeBarVolume(bar, rowEdges, scale);
      for (let row = 0; row < rows; row += 1) values[row] += cells[row] ?? 0;
    }
    const columnTotals = new Float64Array(1);
    for (let row = 0; row < rows; row += 1) columnTotals[0] += values[row] ?? 0;
    return { mode: "price", rows, cols: 1, rowEdges, values, columnTotals };
  }

  const values = new Float64Array(bars.length * rows);
  const columnTotals = new Float64Array(bars.length);
  bars.forEach((bar, col) => {
    const cells = distributeBarVolume(bar, rowEdges, scale);
    let total = 0;
    for (let row = 0; row < rows; row += 1) {
      const value = cells[row] ?? 0;
      values[col * rows + row] = value;
      total += value;
    }
    columnTotals[col] = total;
  });
  return { mode: "grid", rows, cols: bars.length, rowEdges, values, columnTotals };
}

/**
 * The value at the given percentile of the non-zero samples (nearest-rank).
 * Zero samples are ignored: a quiet board must not be normalised by its blanks.
 */
export function heatPercentile(values: ArrayLike<number>, percentile: number): number {
  const positives: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (Number.isFinite(value) && value > 0) positives.push(value);
  }
  if (positives.length === 0) return 0;
  positives.sort((a, b) => a - b);
  const p = Number.isFinite(percentile) ? Math.min(100, Math.max(1, percentile)) : 95;
  const rank = Math.min(positives.length - 1, Math.max(0, Math.ceil((p / 100) * positives.length) - 1));
  return positives[rank];
}

/**
 * Map raw cells to 0–1 against the percentile, optionally through log1p (so a
 * handful of enormous bars stop flattening everything else to nothing) and then
 * through `stretch` (a gamma), which is what keeps the top steps from swallowing
 * the whole visible range.
 */
export function normalizeHeat(
  values: ArrayLike<number>,
  percentile: number,
  log: boolean,
  stretch = 1,
): Float32Array {
  const out = new Float32Array(values.length);
  const capRaw = heatPercentile(values, percentile);
  if (!(capRaw > 0)) return out;
  const cap = log ? Math.log1p(capRaw) : capRaw;
  if (!(cap > 0)) return out;
  const gamma = clampHeatStretch(stretch);
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (!Number.isFinite(value) || value <= 0) continue;
    const scaled = log ? Math.log1p(value) : value;
    const linear = Math.min(1, scaled / cap);
    out[i] = gamma === 1 ? linear : linear ** gamma;
  }
  return out;
}

/** The ramp step a normalised value falls in, or -1 for an empty cell. */
export function heatStepIndex(normalized: number, steps = HEAT_RAMP_STEPS): number {
  const n = Math.max(1, Math.trunc(steps));
  if (!Number.isFinite(normalized) || normalized <= 0) return -1;
  return Math.min(n - 1, Math.floor(normalized * n));
}

/**
 * Paint alpha (0–1) for a normalised cell: the step's ladder alpha, scaled by
 * the intensity control and hard-capped at {@link HEAT_OPACITY_CAP}. Discrete
 * per step on purpose — five visibly different opacities read as five bands,
 * where a continuous alpha curve collapsed into “everything looks the same”.
 */
export function heatPaintAlpha(
  normalized: number,
  intensity: number,
  opacity: number,
  steps = HEAT_RAMP_STEPS,
): number {
  const step = heatStepIndex(normalized, steps);
  if (step < 0) return 0;
  const n = Math.max(1, Math.trunc(steps));
  const t = n === 1 ? 1 : step / (n - 1);
  const ceiling = Math.min(HEAT_OPACITY_CAP, clampHeatOpacity(opacity));
  const strength = clampHeatIntensity(intensity) / 100;
  return Math.min(
    HEAT_OPACITY_CAP / 100,
    (ceiling / 100) * (HEAT_STEP_ALPHA_FLOOR + (1 - HEAT_STEP_ALPHA_FLOOR) * t) * strength,
  );
}

/** The old continuous formula, kept for the cap contract tests. */
export function heatCellAlpha(normalized: number, intensity: number, opacity: number): number {
  const strength = (clampHeatIntensity(intensity) / 100) * (clampHeatOpacity(opacity) / 100);
  if (!Number.isFinite(normalized) || normalized <= 0) return 0;
  return Math.min(HEAT_OPACITY_CAP / 100, normalized * strength);
}

/** Compact volume label for the legend and the hover tooltip (1200 → 1.2K). */
export function formatHeatVolume(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  const units: Array<[number, string]> = [
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [size, suffix] of units) {
    if (value >= size) {
      const scaled = value / size;
      const text = scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(scaled >= 10 ? 1 : 2);
      return `${text.replace(/\.0+$/, "").replace(/(\.\d)0$/, "$1")}${suffix}`;
    }
  }
  return value >= 10 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, "");
}
