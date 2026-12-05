import {
  buildHeatGrid,
  clampHeatOpacity,
  distributeBarVolume,
  HEAT_DEFAULTS,
  HEAT_OPACITY_CAP,
  heatCellAlpha,
  heatPercentile,
  heatRowEdges,
  heatRowForPrice,
  normalizeHeat,
  type HeatBar,
} from "@/lib/volume-heat/model";
import { heatContentKey, heatPaintFrame, planHeatPaint } from "@/lib/volume-heat/cache";
import {
  contrastSafeOpacity,
  HEAT_CANDLE_MIN_CONTRAST,
  heatAtOpacity,
  heatRampStops,
  mixColor,
  parseColor,
  rampSeed,
  toHex,
} from "@/lib/volume-heat/ramp";
import { contrastRatio } from "@/lib/theme-contrast";
import {
  BLACK_THEME,
  CLASSIC_THEME,
  DARK_THEME,
  GRUVBOX_THEME,
  LIGHT_THEME,
} from "../../lib/charting/core/theme";

/**
 * Volume Heat maths and cache.
 *
 * The one promise the approximation must keep: heat is fuzzy about WHERE volume
 * happened (a candle is one aggregate), never about HOW MUCH — the cells of a
 * bar sum to that bar's volume exactly.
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

function themeOf(theme: typeof DARK_THEME) {
  return {
    background: theme.background,
    upColor: theme.upColor,
    downColor: theme.downColor,
    textColor: theme.textColor,
    gridColor: theme.gridColor,
  };
}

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
    // Geometric steps: each band is the same ratio, not the same price delta.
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
      const inside = edges[row] >= 98.9 && edges[row + 1] <= 101.1;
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
    const middle = 10; // ~104.5, between the two bars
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
    const grid = buildHeatGrid(bars, {
      mode: "price",
      rows: 32,
      low: 97,
      high: 106,
      scale: "linear",
    });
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
    const grid = buildHeatGrid(bars, {
      mode: "grid",
      rows: 16,
      low: 97,
      high: 106,
      scale: "linear",
    });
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
    expect(normalized[9]).toBe(1); // the outlier is clamped, not extrapolated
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

  it("caps the paint alpha no matter what was persisted", () => {
    expect(heatCellAlpha(1, 100, 100)).toBeCloseTo(HEAT_OPACITY_CAP / 100);
    expect(clampHeatOpacity(90)).toBe(HEAT_OPACITY_CAP);
    expect(clampHeatOpacity(-5)).toBe(0);
    expect(clampHeatOpacity(Number.NaN)).toBe(HEAT_DEFAULTS.opacity);
  });
});

describe("bitmap cache", () => {
  const base = {
    symbol: "BTCUSDT.P",
    timeframe: "1m",
    mode: "grid",
    scale: "linear",
    ramp: "accent",
    intensity: 100,
    opacity: 22,
    percentile: 95,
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
    expect(heatContentKey({ ...base, fromBar: 101 })).not.toBe(a);
    expect(heatContentKey({ ...base, width: 801 })).not.toBe(a);
    expect(heatContentKey({ ...base, pitch: 8.4 })).not.toBe(heatContentKey({ ...base, pitch: 8.1 }));
  });
});

describe("ramp", () => {
  it("steps one hue from the background to the seed", () => {
    const theme = themeOf(DARK_THEME);
    const stops = heatRampStops(theme, "accent", 6);
    expect(stops).toHaveLength(6);
    expect(stops[stops.length - 1]).toBe(toHex(parseColor(rampSeed(theme, "accent"))!));
    expect(stops[0]).not.toBe(stops[5]);
    // Every stop is a mix of the same two endpoints: no hue jumps.
    expect(stops[2]).toBe(mixColor(theme.background, rampSeed(theme, "accent"), 3 / 6));
  });

  it("never drops a candle below 3:1, or below its own bare-chart contrast", () => {
    const failures: string[] = [];
    for (const [name, palette] of PALETTES) {
      const theme = themeOf(palette);
      for (const ramp of ["accent", "bull", "bear"] as const) {
        const opacity = contrastSafeOpacity(theme, ramp, HEAT_OPACITY_CAP);
        const paint = heatAtOpacity(theme, ramp, opacity);
        for (const [token, candle] of [
          ["up", theme.upColor],
          ["down", theme.downColor],
        ] as const) {
          const floor = Math.min(
            HEAT_CANDLE_MIN_CONTRAST,
            contrastRatio(candle, theme.background),
          );
          const ratio = contrastRatio(candle, paint);
          if (ratio < floor - 1e-6) failures.push(`${name}/${ramp} ${token} ${ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("never exceeds the hard opacity cap", () => {
    for (const [, palette] of PALETTES) {
      for (const ramp of ["accent", "bull", "bear"] as const) {
        expect(contrastSafeOpacity(themeOf(palette), ramp, HEAT_OPACITY_CAP)).toBeLessThanOrEqual(
          HEAT_OPACITY_CAP,
        );
      }
    }
  });
});
