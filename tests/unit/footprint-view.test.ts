import { describe, expect, test } from "@jest/globals";
import type { FootprintBarData } from "@/lib/footprint/fold";
import { makeGrid } from "@/lib/footprint/grid";
import type { FootprintGeometry, FootprintInk } from "@/lib/footprint/layout";
import { asView, clusterWidth, layoutLadder } from "@/lib/footprint/view";

const INK: FootprintInk = {
  background: "#131722",
  up: "#26a69a",
  down: "#ef5350",
  muted: "#d1d4dc",
};

const GEOMETRY: FootprintGeometry = {
  leftPx: 0,
  pitchPx: 40,
  barWidthPx: 36,
  topPx: 100,
  rowPx: 10,
  topRow: 64_300,
};

function bar(time: number, rows: Array<[number, number, number]>): FootprintBarData {
  const mapped = rows.map(([row, buy, sell]) => ({
    row,
    price: 0,
    buy,
    sell,
    total: buy + sell,
    delta: buy - sell,
  }));
  return {
    time,
    rows: mapped,
    buy: mapped.reduce((n, row) => n + row.buy, 0),
    sell: mapped.reduce((n, row) => n + row.sell, 0),
    volume: mapped.reduce((n, row) => n + row.total, 0),
    delta: 0,
    busiestRow: null,
    coverage: 1,
    partial: false,
  };
}

describe("view", () => {
  test("unknown values fall back to Columns", () => {
    expect(asView("ladder")).toBe("ladder");
    expect(asView("cluster")).toBe("cluster");
    expect(asView("nonsense")).toBe("columns");
    expect(asView(undefined)).toBe("columns");
  });

  test("cluster width is the row's share of the busiest row", () => {
    expect(clusterWidth(50, 100, 200)).toBe(100);
    expect(clusterWidth(100, 100, 200)).toBe(200);
    expect(clusterWidth(0, 100, 200)).toBe(1); // never a zero-width sliver
    expect(clusterWidth(5, 0, 200)).toBe(1);
    expect(clusterWidth(5, 10, 0)).toBe(0);
  });
});

describe("layoutLadder", () => {
  const grid = makeGrid("0.1", 10, 1);

  test("aggregates the same price level across every visible bar", () => {
    const bands = layoutLadder({
      bars: [
        bar(60, [[64_299, 2, 1], [64_300, 1, 0]]),
        bar(120, [[64_299, 3, 4]]),
      ],
      geometry: GEOMETRY,
      grid,
      ink: INK,
      widthPx: 200,
    });
    const top = bands.find((band) => band.row === 64_300)!;
    const lower = bands.find((band) => band.row === 64_299)!;
    expect(lower).toMatchObject({ buy: 5, sell: 5, total: 10 });
    expect(top).toMatchObject({ buy: 1, sell: 0, total: 1 });
  });

  test("orders levels top-down as they appear on screen", () => {
    const bands = layoutLadder({
      bars: [bar(60, [[64_298, 1, 0], [64_300, 2, 0]])],
      geometry: GEOMETRY,
      grid,
      ink: INK,
      widthPx: 200,
    });
    expect(bands.map((band) => band.row)).toEqual([64_300, 64_298]);
    expect(bands[0]!.y).toBeLessThan(bands[1]!.y);
  });

  test("places each band exactly on its candle row", () => {
    const bands = layoutLadder({
      bars: [bar(60, [[64_298, 1, 0]])],
      geometry: GEOMETRY,
      grid,
      ink: INK,
      widthPx: 200,
    });
    const band = bands[0]!;
    expect(band.y).toBe(GEOMETRY.topPx + (GEOMETRY.topRow - 64_298) * GEOMETRY.rowPx);
    expect(band.h).toBe(GEOMETRY.rowPx);
  });

  test("the busiest level is the widest, and its bar is split buy/sell", () => {
    const bands = layoutLadder({
      bars: [bar(60, [[64_299, 0, 8], [64_300, 4, 0]])],
      geometry: GEOMETRY,
      grid,
      ink: INK,
      widthPx: 200,
    });
    const busiest = bands.find((band) => band.total === 8)!;
    const quieter = bands.find((band) => band.total === 4)!;
    expect(busiest.width).toBe(200);
    expect(quieter.width).toBe(100);
    expect(busiest.sellWidth).toBe(200);
    expect(quieter.sellWidth).toBe(0);
  });

  test("labels a level with its exact price", () => {
    const bands = layoutLadder({
      bars: [bar(60, [[64_300, 1, 0]])],
      geometry: GEOMETRY,
      grid,
      ink: INK,
      widthPx: 200,
    });
    expect(bands[0]!.label).toBe("64300.0");
  });

  test("drops levels above the visible top row and returns nothing for no data", () => {
    expect(
      layoutLadder({
        bars: [bar(60, [[GEOMETRY.topRow + 1, 1, 0]])],
        geometry: GEOMETRY,
        grid,
        ink: INK,
        widthPx: 200,
      }),
    ).toEqual([]);
    expect(layoutLadder({ bars: [], geometry: GEOMETRY, grid, ink: INK, widthPx: 200 })).toEqual([]);
  });
});
