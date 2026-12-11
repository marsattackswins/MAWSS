import { describe, expect, test } from "@jest/globals";
import { foldBaseRows } from "@/lib/footprint/fold";
import { makeGrid, rowIndexForUnits } from "@/lib/footprint/grid";
import { priceToUnits } from "@/lib/footprint/tick";

/**
 * Base rows → display rows.
 *
 * The engine always records and pushes BASE rows (multiple 1): the grid is
 * stored with the data and never migrates. The layer picks a display multiple
 * from the visible price range. Regression: the layer laid payload rows out as
 * if they were display rows, so whenever the auto multiple was above 1 every row
 * sat above the visible top row, nothing painted, and the hover tooltip could
 * never resolve a row.
 */
describe("foldBaseRows", () => {
  test("multiple 1 keeps one output row per base row", () => {
    expect(foldBaseRows([[10, 2, 1], [11, 3, 4]], 1)).toEqual([
      { row: 10, buy: 2, sell: 1, total: 3, delta: 1 },
      { row: 11, buy: 3, sell: 4, total: 7, delta: -1 },
    ]);
  });

  test("groups a display row's base rows and sums each side", () => {
    const rows = foldBaseRows([[10, 2, 1], [11, 3, 4], [12, 1, 1]], 3);
    expect(rows).toEqual([
      { row: 3, buy: 5, sell: 5, total: 10, delta: 0 },
      { row: 4, buy: 1, sell: 1, total: 2, delta: 0 },
    ]);
  });

  test("sorts rows ascending and never merges across a boundary", () => {
    const rows = foldBaseRows([[12, 1, 0], [10, 2, 0], [11, 1, 0], [9, 5, 0]], 2);
    expect(rows.map((row) => row.row)).toEqual([4, 5, 6]);
    expect(rows[0]).toMatchObject({ buy: 5, total: 5 });
    expect(rows[1]).toMatchObject({ buy: 3, total: 3 });
  });

  test("a floor filter must not be applied twice on the display grid", () => {
    // A base row below the multiple still lands in row 0, not a negative row.
    expect(foldBaseRows([[1, 4, 0]], 4)).toEqual([{ row: 0, buy: 4, sell: 0, total: 4, delta: 4 }]);
  });

  test("a junk multiple falls back to the base grid", () => {
    expect(foldBaseRows([[7, 1, 1]], 0)[0]!.row).toBe(7);
    expect(foldBaseRows([[7, 1, 1]], Number.NaN)[0]!.row).toBe(7);
  });

  test("display row N is the price bucket rowIndexForUnits reports", () => {
    // The layer places a cell at `row`, and the tooltip resolves the hovered
    // price with rowIndexForUnits. Both must agree or no hover ever hits.
    const grid = makeGrid("0.10", 5, 3); // 1.50 rows
    const rows = foldBaseRows([[120, 1, 2], [121, 2, 0]], 3);
    const row = rows[0]!.row;
    const price = row * grid.rowTicks * grid.multiple * 10 ** -grid.digits;
    const hovered = rowIndexForUnits(priceToUnits(price, grid.digits)!, grid);
    expect(hovered).toBe(row);
  });
});
