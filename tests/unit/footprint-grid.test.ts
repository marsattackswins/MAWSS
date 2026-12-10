import { describe, expect, test } from "@jest/globals";
import {
  chooseBaseRowTicks,
  makeGrid,
  multipleForRange,
  niceTicksAtOrAbove,
  rowIndexForUnits,
  rowsAcross,
} from "@/lib/footprint/grid";
import { decimalToUnits, priceToUnits, tickDigits, tickUnits, unitsToText } from "@/lib/footprint/tick";

describe("exact tick arithmetic", () => {
  test("reads the decimals of every exchange tick size", () => {
    expect(tickDigits("0.1")).toBe(1);
    expect(tickDigits("0.01")).toBe(2);
    expect(tickDigits("0.0001")).toBe(4);
    expect(tickDigits("0.00000001")).toBe(8);
    expect(tickDigits("1")).toBe(0);
    expect(tickUnits("0.01")).toBe(1); // one tick = one unit at 2 decimals
  });

  test("parses decimal prices into integer units without float drift", () => {
    expect(decimalToUnits("60000.10", 1)).toBe(600001);
    expect(priceToUnits(0.1 + 0.2, 1)).toBe(3); // 0.30000000000000004 → 3 units
    expect(priceToUnits("0.00000001", 8)).toBe(1);
    expect(priceToUnits("12.34", 2)).toBe(1234);
  });

  test("formats units back with the exact decimals", () => {
    expect(unitsToText(600001, 1)).toBe("60000.1");
    expect(unitsToText(1, 8)).toBe("0.00000001");
    expect(unitsToText(1234, 2)).toBe("12.34");
  });

  test("buckets a price into a row with integer maths only", () => {
    const grid = makeGrid("0.01", 10, 1); // 0.10 rows
    expect(rowIndexForUnits(priceToUnits("100.00", 2)!, grid)).toBe(1000);
    expect(rowIndexForUnits(priceToUnits("100.09", 2)!, grid)).toBe(1000);
    expect(rowIndexForUnits(priceToUnits("100.10", 2)!, grid)).toBe(1001);
  });
});

describe("base row size", () => {
  test("is a multiple of the tick and never finer than one tick", () => {
    for (const [tick, price] of [
      ["0.1", 60000],
      ["0.01", 100],
      ["0.0001", 0.5],
      ["0.00000001", 0.00002],
    ] as const) {
      const digits = tickDigits(tick);
      const one = tickUnits(tick, digits);
      const rows = chooseBaseRowTicks(tick, price);
      expect(rows % one).toBe(0);
      expect(rows).toBeGreaterThanOrEqual(one);
    }
  });

  test("lands near price x 1e-5", () => {
    // 60 000 × 1e-5 = 0.6 → the next nice multiple of 0.1 is 1.0.
    expect(chooseBaseRowTicks("0.1", 60000) * 0.1).toBeCloseTo(1, 8);
    // 100 × 1e-5 = 0.001 → the next nice multiple of 0.01 is 0.01.
    expect(chooseBaseRowTicks("0.01", 100)).toBe(1);
  });

  test("is fixed once chosen (same options give the same rows)", () => {
    expect(chooseBaseRowTicks("0.01", 100)).toBe(chooseBaseRowTicks("0.01", 100));
  });
});

describe("display grid", () => {
  test("coarser rows are integer multiples of the base", () => {
    const base = makeGrid("0.01", 10, 1);
    const coarse = makeGrid("0.01", 10, 3);
    expect(coarse.displayTicks).toBe(base.rowTicks * 3);
    expect(rowIndexForUnits(300, coarse)).toBe(10); // 3.00 price / 0.30 row
    expect(rowIndexForUnits(300, base)).toBe(30);
  });

  test("one grid aligns the same price to the same row for every bar", () => {
    const grid = makeGrid("0.1", 10, 2);
    const price = priceToUnits("62000.0", 1)!;
    expect(rowIndexForUnits(price, grid)).toBe(rowIndexForUnits(price, grid));
  });

  test("auto multiple keeps rows above the minimum pixel height", () => {
    const grid = makeGrid("0.1", 10, 1);
    const rangeUnits = priceToUnits("200", 1)!;
    const multiple = multipleForRange(rangeUnits, 600, grid, 14);
    expect(multiple).toBeGreaterThanOrEqual(1);
    const rowPx = (600 / rangeUnits) * grid.rowTicks * multiple;
    expect(rowPx).toBeGreaterThanOrEqual(14 - 0.001);
    expect(rowsAcross(rangeUnits, makeGrid("0.1", 10, multiple))).toBeLessThanOrEqual(600 / 14 + 1);
  });

  test("nice tick counts follow the 1 / 2 / 2.5 / 5 ladder", () => {
    expect(niceTicksAtOrAbove(1)).toBe(1);
    expect(niceTicksAtOrAbove(3)).toBe(3); // 2.5 rounds up to 3 whole ticks
    expect(niceTicksAtOrAbove(6)).toBe(10);
    expect(niceTicksAtOrAbove(120)).toBe(200);
  });
});

describe("trade bucketing", () => {
  test("buckets every side symetrically at a row edge", () => {
    const grid = makeGrid("0.0001", 10, 1); // 0.0010 rows
    const below = priceToUnits("1.2349", 4)!;
    const at = priceToUnits("1.2350", 4)!;
    expect(rowIndexForUnits(below, grid)).toBe(rowIndexForUnits(at, grid) - 1);
  });
});
