import { describe, expect, test } from "@jest/globals";
import type { FootprintBarData } from "@/lib/footprint/fold";
import {
  formatDelta,
  formatVolume,
  layoutFootprint,
  MIN_CELL_PX,
  type FootprintGeometry,
  type FootprintInk,
} from "@/lib/footprint/layout";
import { cellInk, contrastRatio, mixColors, parseColor, MIN_TEXT_CONTRAST } from "@/lib/footprint/palette";

const INK: FootprintInk = {
  background: "#131722",
  up: "#26a69a",
  down: "#ef5350",
  muted: "#8a8f98",
};

const GEOMETRY: FootprintGeometry = {
  leftPx: 0,
  pitchPx: 34,
  barWidthPx: 32,
  topPx: 10,
  rowPx: 16,
  topRow: 10,
};

function bar(time: number, rows: Array<[number, number, number]>, partial = false): FootprintBarData {
  const mapped = rows.map(([row, buy, sell]) => ({
    row,
    price: row,
    buy,
    sell,
    total: buy + sell,
    delta: buy - sell,
  }));
  return {
    time,
    rows: mapped,
    buy: mapped.reduce((sum, row) => sum + row.buy, 0),
    sell: mapped.reduce((sum, row) => sum + row.sell, 0),
    volume: mapped.reduce((sum, row) => sum + row.total, 0),
    delta: mapped.reduce((sum, row) => sum + row.delta, 0),
    busiestRow: null,
    coverage: partial ? 0.4 : 1,
    partial,
  };
}

const BARS = [bar(60, [[9, 4, 1], [10, 2, 6]]), bar(120, [[8, 1, 1]])];

describe("volume text", () => {
  test("keeps three significant digits with a unit suffix", () => {
    expect(formatVolume(0)).toBe("0");
    expect(formatVolume(9.44)).toBe("9.44");
    expect(formatVolume(12.34)).toBe("12.3");
    expect(formatVolume(1234)).toBe("1.23k");
    expect(formatVolume(8_300_000)).toBe("8.3M");
    expect(formatDelta(-12.5)).toBe("−12.5");
    expect(formatDelta(3)).toBe("+3");
  });
});

describe("layout modes", () => {
  test("split mode writes sell · buy on a cell that fits text", () => {
    const layout = layoutFootprint({ bars: BARS, mode: "split", lod: "auto", geometry: GEOMETRY, ink: INK, maxTextDraws: 100 });
    const cells = layout.bars[0]!.cells;
    expect(cells).toHaveLength(2);
    expect(cells[0]!.text).toBe("1 · 4");
    expect(layout.textDraws).toBe(3);
  });

  test("delta mode writes a signed delta", () => {
    const layout = layoutFootprint({ bars: BARS, mode: "delta", lod: "auto", geometry: GEOMETRY, ink: INK, maxTextDraws: 100 });
    expect(layout.bars[0]!.cells[0]!.text).toBe("+3");
    expect(layout.bars[0]!.cells[1]!.text).toBe("−4");
  });

  test("total mode writes the row total", () => {
    const layout = layoutFootprint({ bars: BARS, mode: "total", lod: "auto", geometry: GEOMETRY, ink: INK, maxTextDraws: 100 });
    expect(layout.bars[0]!.cells[0]!.text).toBe("5");
  });

  test("every mode keeps the same rectangles", () => {
    const rect = (mode: "split" | "delta" | "total", index: number) =>
      layoutFootprint({ bars: BARS, mode, lod: "blocks", geometry: GEOMETRY, ink: INK, maxTextDraws: 0 })
        .bars[0]!.cells[index];
    for (let i = 0; i < 2; i += 1) {
      const a = rect("split", i)!;
      const b = rect("delta", i)!;
      expect([a.row, a.x, a.y, a.w, a.h]).toEqual([b.row, b.x, b.y, b.w, b.h]);
    }
  });

  test("cells sit on their row's pixel band", () => {
    const layout = layoutFootprint({ bars: BARS, mode: "split", lod: "text", geometry: GEOMETRY, ink: INK, maxTextDraws: 100 });
    const row10 = layout.bars[0]!.cells.find((cell) => cell.row === 10)!;
    expect(row10.y).toBe(GEOMETRY.topPx); // topRow is 10
    expect(row10.h).toBe(GEOMETRY.rowPx);
    const row9 = layout.bars[0]!.cells.find((cell) => cell.row === 9)!;
    expect(row9.y).toBe(GEOMETRY.topPx + GEOMETRY.rowPx);
  });
});

describe("level of detail", () => {
  test("blocks mode never emits text", () => {
    const layout = layoutFootprint({ bars: BARS, mode: "split", lod: "blocks", geometry: GEOMETRY, ink: INK, maxTextDraws: 100 });
    expect(layout.textDraws).toBe(0);
    expect(layout.bars.flatMap((entry) => entry.cells).every((cell) => cell.text === null)).toBe(true);
  });

  test("candle mode draws no cells at all", () => {
    const layout = layoutFootprint({ bars: BARS, mode: "split", lod: "candle", geometry: GEOMETRY, ink: INK, maxTextDraws: 100 });
    expect(layout.bars.every((entry) => entry.asCandle && entry.cells.length === 0)).toBe(true);
  });

  test("rows shorter than the cell floor fall back to the candle", () => {
    const layout = layoutFootprint({
      bars: BARS,
      mode: "split",
      lod: "auto",
      geometry: { ...GEOMETRY, rowPx: MIN_CELL_PX - 0.5 },
      ink: INK,
      maxTextDraws: 100,
    });
    expect(layout.bars.every((entry) => entry.asCandle)).toBe(true);
  });

  test("a narrow bar cannot hold two numbers", () => {
    const layout = layoutFootprint({
      bars: BARS,
      mode: "split",
      lod: "auto",
      geometry: { ...GEOMETRY, pitchPx: 6, barWidthPx: 5 },
      ink: INK,
      maxTextDraws: 100,
    });
    expect(layout.textDraws).toBe(0);
  });

  test("the text budget is a hard cap per frame", () => {
    const many = Array.from({ length: 20 }, (_, i) => bar(i * 60, [[10, 1, 1]]));
    const layout = layoutFootprint({ bars: many, mode: "split", lod: "text", geometry: GEOMETRY, ink: INK, maxTextDraws: 6 });
    expect(layout.textDraws).toBe(6);
    expect(layout.textSkipped).toBe(14);
  });

  test("a partial bar is flagged and keeps its rows", () => {
    const layout = layoutFootprint({ bars: [bar(60, [[10, 1, 1]], true)], mode: "split", lod: "auto", geometry: GEOMETRY, ink: INK, maxTextDraws: 10 });
    expect(layout.bars[0]!.partial).toBe(true);
    expect(layout.bars[0]!.cells.length).toBe(1);
  });
});

describe("cell ink", () => {
  test("text is black or white and the better contrast wins", () => {
    const dark = cellInk("#131722", "#26a69a", 0.5);
    expect(["#000000", "#ffffff"]).toContain(dark.text);
    const bg = parseColor("#131722")!;
    const painted = parseColor(dark.fill)!;
    expect(contrastRatio(painted, parseColor(dark.text)!)).toBeGreaterThan(1);
    expect(contrastRatio(bg, parseColor(dark.text)!)).toBeGreaterThan(MIN_TEXT_CONTRAST);
  });

  test("the fill keeps its alpha so the candle shows through", () => {
    expect(cellInk("#131722", "#ef5350", 0.4).fill).toContain("rgba(");
  });

  test("the chosen ink always reaches 4.5:1 on the painted cell", () => {
    for (const background of ["#131722", "#000000", "#ffffff", "#f4f4f4", "#2b2b2b"]) {
      for (const side of ["#26a69a", "#ef5350", "#8a8f98"]) {
        for (const alpha of [0.14, 0.4, 0.76]) {
          const ink = cellInk(background, side, alpha);
          const painted = mixColors(parseColor(background)!, parseColor(ink.fill)!, alpha);
          expect(contrastRatio(painted, parseColor(ink.text)!)).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST - 0.001);
          expect(ink.lowContrast).toBe(false);
        }
      }
    }
  });
});
