import {
  buildHeatGrid,
  clampHeatOpacity,
  clampHeatStretch,
  distributeBarVolume,
  formatHeatVolume,
  HEAT_DEFAULTS,
  HEAT_OPACITY_CAP,
  HEAT_RAMP_STEPS,
  HEAT_STEP_ALPHA_FLOOR,
  heatCellAlpha,
  heatPaintAlpha,
  heatPercentile,
  heatRowEdges,
  heatRowForPrice,
  heatStepIndex,
  normalizeHeat,
  type HeatBar,
  type HeatRampId,
} from "@/lib/volume-heat/model";
import { heatContentKey, heatPaintFrame, planHeatPaint } from "@/lib/volume-heat/cache";
import {
  contrastSafeOpacity,
  heatAtOpacity,
  heatContrastReport,
  heatPaintSteps,
  heatRampStops,
  HEAT_CANDLE_MIN_CONTRAST,
  HEAT_RAMP_IDS,
  isDarkSurface,
  MIN_HEAT_CEILING,
  mixColor,
  parseColor,
  toHex,
  type ThemeColors,
} from "@/lib/volume-heat/ramp";
import { deltaEHex, deltaE2000, srgbToLab } from "@/lib/volume-heat/perceptual";
import { heatLegendModel } from "@/lib/volume-heat/legend";
import { heatHoverFromGrid, heatHoverLines, formatHeatPrice } from "@/lib/volume-heat/hover";
import { contrastRatio } from "@/lib/theme-contrast";
import {
  BLACK_THEME,
  CLASSIC_THEME,
  DARK_THEME,
  GRUVBOX_THEME,
  LIGHT_THEME,
} from "../../lib/charting/core/theme";

/**
 * Volume Heat maths, ramp and cache.
 *
 * The promises pinned here:
 *  1. heat is fuzzy about WHERE volume happened (a candle is one aggregate),
 *     never about HOW MUCH — the cells of a bar sum to that bar's volume;
 *  2. the ramp is legible: five steps, CIEDE2000-separated, chromatic, and every
 *     palette actually draws something (the first version drew NOTHING in gruvbox
 *     and light — its contrast guard returned 0 % alpha there);
 *  3. candles and chrome survive the overlay at the palette's own ceiling;
 *  4. normalisation spreads the data: no more than 30 % of non-empty cells in the
 *     top three steps of a realistic day of volume.
 */

function bar(over: Partial<HeatBar> = {}): HeatBar {
  return {
    time: 1_700_000_000_000,
    open: 100,
    high: 102,
    low: 98,
    close: 101,
    volume: 500,
    ...over,
  };
}

function sum(values: ArrayLike<number>): number {
  let total = 0;
  for (let i = 0; i < values.length; i += 1) total += values[i] ?? 0;
  return total;
}

const PALETTES: Array<[string, typeof DARK_THEME]> = [
  ["black", BLACK_THEME],
  ["dark", DARK_THEME],
  ["classic", CLASSIC_THEME],
  ["gruvbox", GRUVBOX_THEME],
  ["light", LIGHT_THEME],
];

function themeOf(theme: typeof DARK_THEME): ThemeColors {
  return {
    background: theme.background,
    upColor: theme.upColor,
    downColor: theme.downColor,
    textColor: theme.textColor,
    gridColor: theme.gridColor,
  };
}

/** Deterministic PRNG so the "realistic data" fixture is the same every run. */
function mulberry(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rnd: () => number): number {
  return Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
}

/**
 * A day of 1m BTC volume — the shape the diagnosis asked for: a trend, quiet
 * bars, occasional spikes, lognormal body. Recorded-shape, not live: the suite
 * never touches the network.
 */
function realisticBars(count = 360, seed = 7): HeatBar[] {
  const rnd = mulberry(seed);
  const bars: HeatBar[] = [];
  let price = 63_800;
  for (let i = 0; i < count; i += 1) {
    const trend = (i / count) * 900;
    const open = price;
    const close = open + gauss(rnd) * 22 + trend / count;
    const high = Math.max(open, close) + Math.abs(gauss(rnd)) * 18;
    const low = Math.min(open, close) - Math.abs(gauss(rnd)) * 18;
    const spike = rnd() < 0.02 ? 6 + rnd() * 8 : 1;
    const volume = Math.exp(4.6 + gauss(rnd) * 0.55) * spike;
    bars.push({ time: i, open, high, low, close, volume });
    price = close;
  }
  return bars;
}

const REAL = realisticBars();
const REAL_LOW = Math.min(...REAL.map((b) => b.low));
const REAL_HIGH = Math.max(...REAL.map((b) => b.high));

describe("row edges", () => {
  it("spans the window linearly and multiplicatively", () => {
    const linear = heatRowEdges(100, 200, 4, "linear");
    expect(linear).toHaveLength(5);
    expect(linear[0]).toBeCloseTo(100);
    expect(linear[2]).toBeCloseTo(150);
    expect(linear[4]).toBeCloseTo(200);

    const log = heatRowEdges(100, 200, 4, "log");
    expect(log[0]).toBeCloseTo(100);
    expect(log[4]).toBeCloseTo(200);
    const r0 = log[1] / log[0];
    const r3 = log[4] / log[3];
    expect(r0).toBeCloseTo(r3, 6);
  });

  it("collapses a degenerate window to repeated edges", () => {
    expect(heatRowEdges(100, 100, 3, "linear")).toEqual([100, 100, 100, 100]);
  });

  it("maps prices into a row and clamps outside the window", () => {
    const edges = heatRowEdges(100, 200, 4, "linear");
    expect(heatRowForPrice(100, edges)).toBe(0);
    expect(heatRowForPrice(199, edges)).toBe(3);
    expect(heatRowForPrice(50, edges)).toBe(0);
    expect(heatRowForPrice(500, edges)).toBe(3);
  });
});

describe("bar distribution", () => {
  it("sums to the bar volume exactly, linear and log", () => {
    const bars = [
      bar(),
      bar({ low: 90, high: 130, volume: 1234.5678 }),
      bar({ low: 130, high: 131, volume: 3 }),
      bar({ open: 150, high: 400, low: 149, close: 200, volume: 99_999 }),
    ];
    for (const scale of ["linear", "log"] as const) {
      for (const candidate of bars) {
        const edges = heatRowEdges(80, 450, 64, scale);
        expect(sum(distributeBarVolume(candidate, edges, scale))).toBeCloseTo(
          candidate.volume,
          6,
        );
      }
    }
  });

  it("puts a zero-range bar in exactly one row", () => {
    const edges = heatRowEdges(90, 110, 20, "linear");
    const cells = distributeBarVolume(bar({ low: 100, high: 100, volume: 42 }), edges, "linear");
    expect(cells.filter((value) => value > 0)).toHaveLength(1);
    expect(sum(cells)).toBeCloseTo(42, 9);
    expect(heatRowForPrice(100, edges)).toBe(cells.indexOf(42));
  });

  it("spreads a huge wick evenly instead of spiking at the close", () => {
    const edges = heatRowEdges(0, 100, 10, "linear");
    const cells = distributeBarVolume(
      bar({ low: 0, high: 100, open: 50, close: 50, volume: 1000 }),
      edges,
      "linear",
    );
    for (const value of cells) expect(value).toBeCloseTo(100, 6);
  });

  it("never leaks a bar's volume into another bar's price band", () => {
    const edges = heatRowEdges(90, 110, 20, "linear");
    const cells = distributeBarVolume(bar({ low: 99, high: 101, volume: 10 }), edges, "linear");
    cells.forEach((value, row) => {
      const inside = edges[row]! >= 98.9 && edges[row + 1]! <= 101.1;
      if (!inside) expect(value).toBe(0);
    });
  });

  it("clamps a bar outside the window to the nearest edge row", () => {
    const edges = heatRowEdges(100, 200, 10, "linear");
    const below = distributeBarVolume(bar({ low: 10, high: 20, volume: 7 }), edges, "linear");
    expect(below[0]).toBeCloseTo(7);
    const above = distributeBarVolume(bar({ low: 900, high: 950, volume: 9 }), edges, "linear");
    expect(above[9]).toBeCloseTo(9);
    expect(sum(below) + sum(above)).toBeCloseTo(16, 9);
  });

  it("keeps gaps between bars as gaps", () => {
    const grid = buildHeatGrid(
      [
        bar({ low: 100, high: 101, volume: 10 }),
        bar({ low: 108, high: 109, volume: 20 }),
      ],
      { mode: "grid", rows: 20, low: 99, high: 110, scale: "linear" },
    );
    const middle = 10;
    expect(grid.values[middle]).toBe(0);
    expect(grid.values[grid.rows + middle]).toBe(0);
    expect(sum(grid.values)).toBeCloseTo(30, 6);
  });
});

describe("grid modes", () => {
  const bars = [
    bar({ volume: 10 }),
    bar({ low: 101, high: 104, volume: 20 }),
    bar({ low: 99, high: 100, volume: 30 }),
  ];

  it("price mode sums the visible range by price", () => {
    const grid = buildHeatGrid(bars, { mode: "price", rows: 32, low: 97, high: 106, scale: "linear" });
    expect(grid.cols).toBe(1);
    expect(sum(grid.values)).toBeCloseTo(60, 6);
    expect(grid.columnTotals[0]).toBeCloseTo(60, 6);
  });

  it("bar mode reports one total per bar", () => {
    const grid = buildHeatGrid(bars, { mode: "bar", rows: 1, low: 0, high: 1, scale: "linear" });
    expect([...grid.columnTotals]).toEqual([10, 20, 30]);
    expect(grid.values).toHaveLength(0);
  });

  it("grid mode keeps one column per bar", () => {
    const grid = buildHeatGrid(bars, { mode: "grid", rows: 16, low: 97, high: 106, scale: "linear" });
    expect(grid.cols).toBe(3);
    expect(grid.values).toHaveLength(3 * 16);
    expect(sum(grid.values)).toBeCloseTo(60, 6);
  });
});

describe("normalisation", () => {
  it("takes the nearest-rank percentile", () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(heatPercentile(values, 95)).toBe(10);
    expect(heatPercentile(values, 50)).toBe(5);
    expect(heatPercentile(values, 100)).toBe(10);
    expect(heatPercentile(new Array(10).fill(0), 95)).toBe(0);
  });

  it("clamps against the percentile, not the maximum", () => {
    const values = [1, 2, 2, 2, 2, 2, 2, 2, 2, 100];
    const normalized = normalizeHeat(values, 50, false);
    expect(normalized[0]).toBeCloseTo(0.5);
    expect(normalized[9]).toBe(1);
    expect(normalized[1]).toBeCloseTo(1);
  });

  it("lifts small cells under log scale", () => {
    const values = [1, 100];
    const linear = normalizeHeat(values, 100, false);
    const log = normalizeHeat(values, 100, true);
    expect(linear[0]).toBeCloseTo(0.01);
    expect(log[0] ?? 0).toBeGreaterThan(linear[0] ?? 0);
    expect(log[1]).toBeCloseTo(1);
  });

  it("returns zeros for an empty sample", () => {
    expect([...normalizeHeat([0, 0, 0], 95, false)]).toEqual([0, 0, 0]);
  });

  it("spreads the visible range with the default stretch", () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    const linear = normalizeHeat(values, 95, false, 1);
    const stretched = normalizeHeat(values, 95, false, HEAT_DEFAULTS.stretch);
    const mid = 50;
    expect(stretched[mid]!).toBeLessThan(linear[mid]!);
    expect(stretched[99]).toBeCloseTo(1);
    expect(clampHeatStretch(0.1)).toBe(0.6);
    expect(clampHeatStretch(99)).toBe(2.5);
    expect(clampHeatStretch(Number.NaN)).toBe(HEAT_DEFAULTS.stretch);
  });

  it("keeps no more than 30% of realistic cells in the top three steps", () => {
    const shares: string[] = [];
    for (const mode of ["grid", "price", "bar"] as const) {
      const grid = buildHeatGrid(REAL, {
        mode,
        rows: 96,
        low: REAL_LOW,
        high: REAL_HIGH,
        scale: "linear",
      });
      const values = mode === "bar" ? grid.columnTotals : grid.values;
      const normalized = normalizeHeat(values, 95, false, HEAT_DEFAULTS.stretch);
      let top = 0;
      let nonEmpty = 0;
      for (let i = 0; i < normalized.length; i += 1) {
        const step = heatStepIndex(normalized[i]!, HEAT_RAMP_STEPS);
        if (step < 0) continue;
        nonEmpty += 1;
        if (step >= HEAT_RAMP_STEPS - 3) top += 1;
      }
      const share = top / Math.max(1, nonEmpty);
      shares.push(`${mode} ${(share * 100).toFixed(1)}%`);
      expect(share).toBeLessThanOrEqual(0.3);
    }
    expect(shares).toHaveLength(3);
  });

  it("caps the paint alpha no matter what was persisted", () => {
    expect(heatCellAlpha(1, 100, 100)).toBeCloseTo(HEAT_OPACITY_CAP / 100);
    expect(clampHeatOpacity(90)).toBe(HEAT_OPACITY_CAP);
    expect(clampHeatOpacity(-5)).toBe(0);
    expect(clampHeatOpacity(Number.NaN)).toBe(HEAT_DEFAULTS.opacity);
  });

  it("paints each step at its own alpha, coldest first", () => {
    const alphas = Array.from({ length: HEAT_RAMP_STEPS }, (_, i) =>
      heatPaintAlpha((i + 0.5) / HEAT_RAMP_STEPS, 100, 30),
    );
    for (let i = 1; i < alphas.length; i += 1) {
      expect(alphas[i]!).toBeGreaterThan(alphas[i - 1]!);
    }
    expect(alphas[0]!).toBeCloseTo((30 / 100) * HEAT_STEP_ALPHA_FLOOR);
    expect(alphas[alphas.length - 1]!).toBeCloseTo(0.3);
    // Intensity scales the whole ladder but never past the hard cap.
    expect(heatPaintAlpha(1, 50, 35)).toBeCloseTo(0.175);
    expect(heatPaintAlpha(1, 100, 100)).toBeLessThanOrEqual(HEAT_OPACITY_CAP / 100 + 1e-9);
    expect(heatPaintAlpha(0, 100, 30)).toBe(0);
  });
});

describe("bitmap cache", () => {
  const base = {
    symbol: "BTCUSDT.P",
    timeframe: "1m",
    mode: "grid",
    scale: "linear",
    ramp: "sequential",
    intensity: 100,
    opacity: 30,
    percentile: 95,
    stretch: 1.8,
    cellSize: 0,
    rows: 40,
    fromBar: 100,
    toBar: 200,
    barCount: 500,
    width: 800,
    height: 600,
    pitch: 8,
    priceRange: 120,
  };

  it("reuses the bitmap on a whole-pixel horizontal pan", () => {
    const first = heatPaintFrame(base, 700, 100);
    const panned = heatPaintFrame({ ...base }, 684, 100);
    expect(planHeatPaint(first, panned)).toEqual({ kind: "reuse", dx: -16, dy: 0 });
  });

  it("recomputes on zoom, new data, settings and vertical rescale", () => {
    const first = heatPaintFrame(base, 700, 100);
    expect(planHeatPaint(first, heatPaintFrame({ ...base, pitch: 4 }, 700, 100)).kind).toBe(
      "recompute",
    );
    expect(planHeatPaint(first, heatPaintFrame({ ...base, barCount: 501 }, 700, 100)).kind).toBe(
      "recompute",
    );
    expect(planHeatPaint(first, heatPaintFrame({ ...base, mode: "price" }, 700, 100)).kind).toBe(
      "recompute",
    );
    expect(planHeatPaint(first, heatPaintFrame({ ...base, priceRange: 140 }, 700, 100)).kind).toBe(
      "recompute",
    );
    expect(planHeatPaint(first, heatPaintFrame({ ...base }, 700, 108)).kind).toBe("recompute");
  });

  it("recomputes a fractional shift instead of smearing cells", () => {
    const first = heatPaintFrame(base, 700, 100);
    expect(planHeatPaint(first, heatPaintFrame({ ...base }, 699.4, 100)).kind).toBe("recompute");
  });

  it("keys on everything that changes the pixels", () => {
    const a = heatContentKey(base);
    expect(heatContentKey({ ...base, percentile: 90 })).not.toBe(a);
    expect(heatContentKey({ ...base, stretch: 1.2 })).not.toBe(a);
    expect(heatContentKey({ ...base, ramp: "colorblind" })).not.toBe(a);
    expect(heatContentKey({ ...base, fromBar: 101 })).not.toBe(a);
    expect(heatContentKey({ ...base, width: 801 })).not.toBe(a);
    expect(heatContentKey({ ...base, pitch: 8.4 })).not.toBe(heatContentKey({ ...base, pitch: 8.1 }));
  });
});

describe("perceptual colour", () => {
  it("matches the published CIEDE2000 reference pair", () => {
    // Sharma, Wu & Dalal (2005) test data, pair 1.
    expect(deltaE2000({ L: 50, a: 2.6772, b: -79.7751 }, { L: 50, a: 0, b: -82.7485 })).toBeCloseTo(
      2.0425,
      3,
    );
  });

  it("measures lightness and chroma of the palette surfaces", () => {
    expect(srgbToLab("#ffffff")?.L).toBeCloseTo(100, 1);
    expect(srgbToLab("#000000")?.L).toBeCloseTo(0, 1);
    expect(isDarkSurface(LIGHT_THEME.background)).toBe(false);
    expect(isDarkSurface(DARK_THEME.background)).toBe(true);
  });
});

describe("ramp", () => {
  it("walks one hue path from the background to a chromatic hot end", () => {
    const theme = themeOf(DARK_THEME);
    const stops = heatRampStops(theme, "sequential", HEAT_RAMP_STEPS);
    expect(stops).toHaveLength(HEAT_RAMP_STEPS);
    // Every stop is a real colour and the ends differ.
    for (const stop of stops) expect(parseColor(stop)).not.toBeNull();
    expect(stops[0]).not.toBe(stops[stops.length - 1]);
    expect(toHex(parseColor(stops[0]!)!)).toBe(stops[0]);
    expect(mixColor(stops[0]!, stops[0]!, 1)).toBe(stops[0]);
  });

  it("keeps every ramp ordered and distinguishable in every palette", () => {
    const failures: string[] = [];
    for (const [name, palette] of PALETTES) {
      const theme = themeOf(palette);
      for (const ramp of HEAT_RAMP_IDS) {
        const stops = heatRampStops(theme, ramp, HEAT_RAMP_STEPS);
        const ends = deltaEHex(stops[0]!, stops[stops.length - 1]!);
        if (ends < 40) failures.push(`${name}/${ramp} ends ΔE ${ends.toFixed(1)} < 40`);
        const pairs = stops.slice(1).map((stop, i) => [stops[i]!, stop] as const);
        pairs.forEach(([a, b], i) => {
          const delta = deltaEHex(a, b);
          if (delta < 6) failures.push(`${name}/${ramp} step ${i}→${i + 1} ΔE ${delta.toFixed(1)} < 6`);
        });
        // No step may be a grey: the whole point of this fix.
        const chroma = stops.map((stop) => {
          const lab = srgbToLab(stop);
          return lab ? Math.hypot(lab.a, lab.b) : 0;
        });
        if (Math.max(...chroma) < 20) failures.push(`${name}/${ramp} max chroma ${Math.max(...chroma).toFixed(1)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("never loses a candle to the heat in any palette or ramp", () => {
    const failures: string[] = [];
    for (const [name, theme] of PALETTES) {
      for (const ramp of HEAT_RAMP_IDS) {
        const report = heatContrastReport(themeOf(theme), ramp, HEAT_OPACITY_CAP);
        if (report.failures.length > 0) {
          failures.push(`${name}/${ramp}: ${report.failures.slice(0, 3).join(", ")}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("draws something in every palette (the first version drew nothing in gruvbox and light)", () => {
    for (const [name, palette] of PALETTES) {
      for (const ramp of HEAT_RAMP_IDS) {
        const ceiling = contrastSafeOpacity(themeOf(palette), ramp, HEAT_DEFAULTS.opacity);
        expect({ name, ramp, ceiling }).toEqual({
          name,
          ramp,
          ceiling: expect.any(Number),
        });
        expect(ceiling).toBeGreaterThanOrEqual(MIN_HEAT_CEILING);
        expect(ceiling).toBeLessThanOrEqual(HEAT_OPACITY_CAP);
      }
    }
  });

  it("keeps the painted steps apart as they are actually composited", () => {
    const theme = themeOf(DARK_THEME);
    const paints = heatPaintSteps(theme, "sequential", 30, HEAT_RAMP_STEPS);
    expect(paints).toHaveLength(HEAT_RAMP_STEPS);
    // Five distinct pixels, each cool-to-warm step visibly different.
    expect(new Set(paints).size).toBe(HEAT_RAMP_STEPS);
    for (let i = 1; i < paints.length; i += 1) {
      expect(deltaEHex(paints[i - 1]!, paints[i]!)).toBeGreaterThan(2);
    }
    // The hot end is the busiest cell the legend advertises.
    expect(heatAtOpacity(theme, "sequential", 30)).toBe(paints[paints.length - 1]);
  });

  it("keeps the chart chrome readable above the overlay", () => {
    for (const [name, palette] of PALETTES) {
      const theme = themeOf(palette);
      const report = heatContrastReport(theme, "sequential", HEAT_DEFAULTS.opacity);
      expect({ name, worstChrome: report.worstChrome }).toEqual({
        name,
        worstChrome: expect.any(Number),
      });
      expect(report.worstChrome).toBeGreaterThanOrEqual(1.2);
    }
  });

  it("holds candles at 3:1 wherever the palette allows it", () => {
    const theme = themeOf(BLACK_THEME);
    const ceiling = contrastSafeOpacity(theme, "sequential", 30);
    const paints = heatPaintSteps(theme, "sequential", ceiling, HEAT_RAMP_STEPS);
    for (const paint of paints) {
      expect(contrastRatio(theme.upColor, paint)).toBeGreaterThanOrEqual(
        HEAT_CANDLE_MIN_CONTRAST - 0.05,
      );
      expect(contrastRatio(theme.downColor, paint)).toBeGreaterThanOrEqual(
        HEAT_CANDLE_MIN_CONTRAST - 0.05,
      );
    }
  });
});

describe("legend", () => {
  const theme = themeOf(DARK_THEME);

  it("shows the same ramp, with the volume at both ends", () => {
    const legend = heatLegendModel({
      theme,
      ramp: "sequential",
      opacity: 30,
      minCell: 17,
      capCell: 1960,
      percentile: 95,
      logScale: false,
    });
    expect(legend.steps).toHaveLength(HEAT_RAMP_STEPS);
    expect(legend.steps.map((step) => step.color)).toEqual(
      heatPaintSteps(theme, "sequential", 30, HEAT_RAMP_STEPS),
    );
    expect(legend.low).toBe("17");
    expect(legend.high).toBe("1.96K");
    expect(legend.note).toBe("approximation from candle volume");
    expect(legend.clip).toBe("1.96K = p95");
  });

  it("reads numerically, without relying on colour", () => {
    expect(formatHeatVolume(0)).toBe("0");
    expect(formatHeatVolume(9.4)).toBe("9.4");
    expect(formatHeatVolume(1234)).toBe("1.23K");
    expect(formatHeatVolume(12_400)).toBe("12.4K");
    expect(formatHeatVolume(2_500_000)).toBe("2.5M");
    expect(formatHeatVolume(3.2e9)).toBe("3.2B");
  });

  it("has no clip line at a full percentile", () => {
    const legend = heatLegendModel({
      theme,
      ramp: "accent",
      opacity: 20,
      minCell: 1,
      capCell: 100,
      percentile: 100,
      logScale: false,
    });
    expect(legend.clip).toBeNull();
  });
});

describe("hover readout", () => {
  const bars = [
    bar({ low: 100, high: 104, volume: 1000 }),
    bar({ low: 98, high: 102, volume: 500 }),
  ];
  const grid = buildHeatGrid(bars, { mode: "grid", rows: 8, low: 98, high: 104, scale: "linear" });

  it("reads the cell under the cursor from the painted grid", () => {
    const row = heatRowForPrice(101, grid.rowEdges);
    const expected = distributeBarVolume(bars[0]!, grid.rowEdges, "linear")[row]!;
    const hover = heatHoverFromGrid({ grid, barIndex: 0, firstBar: 0, price: 101 });
    expect(hover).not.toBeNull();
    expect(hover!.value).toBeCloseTo(expected, 6);
    expect(hover!.barTotal).toBeCloseTo(1000, 6);
    expect(hover!.rowLow).toBe(grid.rowEdges[row]);
    expect(hover!.rowHigh).toBe(grid.rowEdges[row + 1]);
  });

  it("returns null outside the painted run", () => {
    expect(heatHoverFromGrid({ grid, barIndex: 9, firstBar: 0, price: 101 })).toBeNull();
  });

  it("labels the estimate as an approximation from candle volume", () => {
    const hover = heatHoverFromGrid({ grid, barIndex: 0, firstBar: 0, price: 101 })!;
    const lines = heatHoverLines(hover);
    expect(lines[0]).toContain("≈");
    expect(lines.join(" ")).toContain("approximation from candle volume");
    expect(lines[1]).toMatch(/% of the bar/);
  });

  it("formats prices with thousands separators", () => {
    expect(formatHeatPrice(64231.5)).toBe("64,231.5");
    expect(formatHeatPrice(9.4567)).toBe("9.46");
  });

  it("works for price and bar modes too", () => {
    const price = buildHeatGrid(bars, {
      mode: "price",
      rows: 8,
      low: 98,
      high: 104,
      scale: "linear",
    });
    const priceHover = heatHoverFromGrid({ grid: price, barIndex: 1, firstBar: 0, price: 101 })!;
    expect(priceHover.mode).toBe("price");
    expect(priceHover.value).toBeGreaterThan(0);
    expect(heatHoverLines(priceHover)[1]).toContain("visible range");

    const barMode = buildHeatGrid(bars, {
      mode: "bar",
      rows: 1,
      low: 0,
      high: 1,
      scale: "linear",
    });
    const barHover = heatHoverFromGrid({ grid: barMode, barIndex: 1, firstBar: 0, price: 101 })!;
    expect(barHover.value).toBeCloseTo(500, 6);
    expect(heatHoverLines(barHover)[0]).toContain("this bar");
  });
});

describe("defaults", () => {
  it("ships a chromatic ramp and a legible ceiling", () => {
    expect(HEAT_DEFAULTS.ramp).toBe("sequential");
    expect(HEAT_DEFAULTS.opacity).toBeGreaterThan(20);
    expect(HEAT_DEFAULTS.opacity).toBeLessThanOrEqual(HEAT_OPACITY_CAP);
    expect(HEAT_DEFAULTS.stretch).toBeGreaterThan(1);
    expect(HEAT_RAMP_IDS).toEqual(["sequential", "accent", "bull", "bear", "colorblind"]);
    const themes: ThemeColors[] = PALETTES.map(([, palette]) => themeOf(palette));
    for (const theme of themes) {
      const ramp = HEAT_DEFAULTS.ramp as HeatRampId;
      expect(heatPaintSteps(theme, ramp, 30, HEAT_RAMP_STEPS)).toHaveLength(HEAT_RAMP_STEPS);
    }
  });
});
