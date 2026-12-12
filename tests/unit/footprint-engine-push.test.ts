import { describe, expect, test } from "@jest/globals";
import {
  closedBarsForStore,
  footprintBarSignature,
  footprintPushIsRedundant,
} from "@/lib/footprint/engine";
import type { FootprintBarPayload } from "@/lib/footprint/settings";

function bar(time: number, buy: number, sell: number): FootprintBarPayload {
  return {
    time,
    rows: buy + sell > 0 ? [[time, buy, sell]] : [],
    buy,
    sell,
    volume: buy + sell,
    coverage: 1,
    partial: false,
  };
}

/**
 * The push gate in `FootprintEngine.push()`.
 *
 * Regression: the gate was `!changed && payload.length > 0`, so the FIRST push
 * of a chart that only had stored history was dropped — a second tab stayed
 * blank until a new print arrived. The host flag is what makes that push go out.
 */
describe("footprintPushIsRedundant", () => {
  test("never drops the first push to a host", () => {
    expect(footprintPushIsRedundant({ changed: false, payloadLength: 3, pushedToHost: false })).toBe(false);
  });

  test("drops a repeat push once the host already has the same data", () => {
    expect(footprintPushIsRedundant({ changed: false, payloadLength: 3, pushedToHost: true })).toBe(true);
  });

  test("always pushes when something changed, or when there is nothing to send", () => {
    expect(footprintPushIsRedundant({ changed: true, payloadLength: 3, pushedToHost: true })).toBe(false);
    expect(footprintPushIsRedundant({ changed: false, payloadLength: 0, pushedToHost: true })).toBe(false);
  });
});

/**
 * Which closed bars go to the store.
 *
 * Regression: a bar saved on its first push was frozen (`lastSavedClosed`), so
 * late prints for that minute never reached history — a second tab restored a
 * bar with 0 buy / 0 sell while the first tab showed 180 / 120.
 */
describe("closedBarsForStore", () => {
  const seconds = 60;
  const nowSec = 1_000_060;

  test("writes a bar the store has not seen", () => {
    const out = closedBarsForStore({ payload: [bar(1_000_000, 5, 5)], seconds, nowSec, saved: new Map() });
    expect(out.map((entry) => entry.time)).toEqual([1_000_000]);
  });

  test("never writes the forming bar", () => {
    const out = closedBarsForStore({ payload: [bar(1_000_060, 5, 5)], seconds, nowSec, saved: new Map() });
    expect(out).toHaveLength(0);
  });

  test("skips an unchanged bar, but rewrites one that gained prints", () => {
    const first = bar(1_000_000, 5, 5);
    const saved = new Map([[first.time, footprintBarSignature(first)]]);
    expect(closedBarsForStore({ payload: [first], seconds, nowSec, saved })).toHaveLength(0);

    const later = bar(1_000_000, 180, 120);
    const out = closedBarsForStore({ payload: [later], seconds, nowSec, saved });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ buy: 180, sell: 120 });
  });
});
