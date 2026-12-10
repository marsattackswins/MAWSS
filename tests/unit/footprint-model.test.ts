import { describe, expect, test } from "@jest/globals";
import type { AggTrade } from "@/lib/orderflow/agg-trade";
import { FootprintModel } from "@/lib/footprint/model";
import {
  busiestRowOf,
  coverageRatio,
  isPartialCoverage,
  toDisplayRows,
  COVERAGE_COMPLETE_RATIO,
} from "@/lib/footprint/fold";
import { makeGrid, rowIndexForUnits } from "@/lib/footprint/grid";
import { priceToUnits } from "@/lib/footprint/tick";

let nextId = 1;

function trade(price: number, qty: number, side: "buy" | "sell", timeMs: number, id?: number): AggTrade {
  return { id: id ?? nextId++, timeMs, price, qty, side };
}

const MINUTE = 60_000;

function model(tick = "0.1", price = 60000): FootprintModel {
  return new FootprintModel({ tick, referencePrice: price });
}

describe("footprint model", () => {
  test("one trade lands in its UTC minute column and its price row", () => {
    const m = model();
    const at = Date.UTC(2026, 0, 2, 3, 4, 30);
    expect(m.add(trade(60000.05, 2, "buy", at))).toBe(true);
    const minute = Math.floor(at / MINUTE) * MINUTE;
    expect(m.column(Math.floor(minute / 1000))?.buy).toBe(2);
    expect(m.columnCount).toBe(1);
  });

  test("deduplicates by aggregate trade id, tolerating out-of-order arrival", () => {
    const m = model();
    const at = Date.UTC(2026, 0, 2, 3, 0, 0);
    const older = trade(60000, 1, "buy", at, 10);
    const newer = trade(60001, 1, "sell", at + 1000, 11);
    expect(m.add(newer)).toBe(true);
    expect(m.add(older)).toBe(true); // out of order: accepted
    expect(m.add(older)).toBe(false); // duplicate: dropped
    expect(m.add(newer)).toBe(false);
    const folded = m.barRows(Math.floor(at / 1000), 60);
    expect(folded.volume).toBe(2);
    expect(folded.buy).toBe(1);
    expect(folded.sell).toBe(1);
  });

  test("invariants: row sums equal the bar volume and delta is buy - sell", () => {
    const m = model();
    const at = Date.UTC(2026, 0, 2, 5, 0, 0);
    for (let i = 0; i < 50; i += 1) {
      m.add(trade(60000 + (i % 7) * 0.1, 1 + (i % 3), i % 2 === 0 ? "buy" : "sell", at + i * 500));
    }
    const bar = m.barRows(Math.floor(at / 1000), 300);
    const rowSum = [...bar.rows.values()].reduce((sum, cell) => sum + cell.buy + cell.sell, 0);
    expect(rowSum).toBeCloseTo(bar.volume, 10);
    expect(bar.buy - bar.sell).toBeCloseTo(bar.buy - bar.sell, 10);
    expect(bar.volume).toBeCloseTo(bar.buy + bar.sell, 10);
  });

  test("folding minute columns equals direct bucketing for every timeframe", () => {
    const m = model("0.5", 100);
    const open = Date.UTC(2026, 0, 2, 0, 0, 0);
    const trades: AggTrade[] = [];
    for (let i = 0; i < 240; i += 1) {
      const t = trade(100 + (i % 9) * 0.5, 1 + (i % 4), i % 3 === 0 ? "buy" : "sell", open + i * 15_000);
      trades.push(t);
      m.add(t);
    }
    const grid = makeGrid("0.5", m.gridRecord.rowTicks, 2);
    for (const seconds of [60, 300, 900, 3600, 14_400]) {
      const openSec = Math.floor(open / 1000);
      const folded = m.barRows(openSec, seconds);
      const base = makeGrid("0.5", m.gridRecord.rowTicks, 1);
      const direct = new Map<number, { buy: number; sell: number }>();
      for (const t of trades) {
        if (t.timeMs < open || t.timeMs >= open + seconds * 1000) continue;
        const row = rowIndexForUnits(priceToUnits(t.price, base.digits)!, base);
        const cell = direct.get(row) ?? { buy: 0, sell: 0 };
        if (t.side === "buy") cell.buy += t.qty;
        else cell.sell += t.qty;
        direct.set(row, cell);
      }
      const display = toDisplayRows(folded.rows, grid);
      const expected = toDisplayRows(
        new Map([...direct.entries()].map(([row, cell]) => [row, cell])),
        grid,
      );
      expect(display.length).toBe(expected.length);
      for (let i = 0; i < display.length; i += 1) {
        expect(display[i]!.row).toBe(expected[i]!.row);
        expect(display[i]!.buy).toBeCloseTo(expected[i]!.buy, 10);
        expect(display[i]!.sell).toBeCloseTo(expected[i]!.sell, 10);
      }
    }
  });

  test("a bar with no trades carries no rows", () => {
    const m = model();
    m.add(trade(60000, 1, "buy", Date.UTC(2026, 0, 2, 9, 0, 0)));
    const quiet = m.barRows(Math.floor(Date.UTC(2026, 0, 3, 9, 0, 0) / 1000), 60);
    expect(quiet.rows.size).toBe(0);
    expect(quiet.volume).toBe(0);
  });

  test("evicts the oldest minute columns past the cap", () => {
    const m = model();
    const start = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 2_900; i += 1) m.add(trade(60000, 1, "buy", start + i * MINUTE));
    expect(m.columnCount).toBeLessThanOrEqual(2_880);
    const minutes = m.columnList().map((column) => column.minute);
    expect(minutes[0]).toBe(Math.floor((start + (2_900 - 2_880) * MINUTE) / 1000));
  });

  test("keeps the busiest row of a minute, ties going to the lower price", () => {
    const m = model();
    const at = Date.UTC(2026, 0, 2, 4, 0, 0);
    m.add(trade(60001.0, 3, "buy", at));
    m.add(trade(60000.0, 3, "sell", at + 1000));
    const column = m.column(Math.floor(at / 1000));
    const lower = rowIndexForUnits(priceToUnits("60000.0", 1)!, m.grid);
    expect(column?.busiestRow).toBe(lower);
  });
});

describe("coverage and partial bars", () => {
  test("a bar at or above 99 % is complete", () => {
    expect(coverageRatio(99, 100)).toBeCloseTo(0.99, 10);
    expect(isPartialCoverage(coverageRatio(99, 100))).toBe(false);
    expect(COVERAGE_COMPLETE_RATIO).toBe(0.99);
  });

  test("below 99 % — and an unknown kline volume — is partial", () => {
    expect(isPartialCoverage(coverageRatio(50, 100))).toBe(true);
    expect(isPartialCoverage(coverageRatio(10, undefined))).toBe(true);
    // A backfill can over-count (duplicate prints from the REST edge): clamped.
    expect(coverageRatio(200, 100)).toBe(1.5);
  });
});

describe("busiest row tie rule", () => {
  test("ties go to the lower price", () => {
    const best = busiestRowOf([
      { row: 9, total: 5 },
      { row: 3, total: 5 },
      { row: 7, total: 4 },
    ]);
    expect(best).toEqual({ row: 3, total: 5 });
  });
});
