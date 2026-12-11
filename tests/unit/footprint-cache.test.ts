import { describe, expect, test } from "@jest/globals";
import {
  footprintContentKey,
  planFootprintPaint,
  type FootprintPaintFrame,
} from "@/lib/footprint/cache";

/**
 * The bitmap cache decision.
 *
 * Regression: the layer used to clear its offscreen bitmap on every frame, so
 * any "reuse" plan blitted an EMPTY bitmap and the grid vanished (a pixel pan, a
 * cursor repaint, the settings dialog opening). The layer now clears only when
 * the bitmap is (re)allocated and bumps a generation on that event; these tests
 * pin the rule that a new generation can never be served from the old bitmap.
 */
function frame(over: Partial<FootprintPaintFrame> = {}): FootprintPaintFrame {
  return { content: "a", generation: 1, originX: 100, originY: 40, ...over };
}

function key(over: Record<string, unknown> = {}): string {
  return footprintContentKey({
    rev: 7,
    symbol: "BTCUSDT",
    tick: "0.10",
    rowTicks: 5,
    multiple: 1,
    barSeconds: 60,
    mode: "split",
    lod: "auto",
    maxTextDraws: 480,
    minPrint: 0,
    fromBar: 230,
    toBar: 239,
    width: 900,
    height: 600,
    pitch: 12,
    priceRange: 40,
    theme: "dark",
    ...over,
  } as Parameters<typeof footprintContentKey>[0]);
}

describe("footprint bitmap plan", () => {
  test("the first paint always recomputes", () => {
    expect(planFootprintPaint(null, frame())).toEqual({ kind: "recompute" });
  });

  test("an unchanged frame with the same bitmap reuses it", () => {
    expect(planFootprintPaint(frame(), frame())).toEqual({ kind: "reuse", dx: 0, dy: 0 });
  });

  test("a whole-pixel pan reuses the bitmap and reports the shift", () => {
    const plan = planFootprintPaint(frame(), frame({ originX: 112, originY: 44 }));
    expect(plan).toEqual({ kind: "reuse", dx: 12, dy: 4 });
  });

  test("a sub-pixel pan recomputes", () => {
    expect(planFootprintPaint(frame(), frame({ originX: 100.4 })).kind).toBe("recompute");
  });

  test("a cleared bitmap is NEVER reused, even for identical content", () => {
    // The settings dialog opening (or a resize) resizes the bitmap: its pixels
    // are gone while the content key stays the same.
    expect(planFootprintPaint(frame(), frame({ generation: 2 })).kind).toBe("recompute");
  });

  test("a mode change recomputes", () => {
    const previous = frame({ content: key({ mode: "split" }) });
    const next = frame({ content: key({ mode: "delta" }) });
    expect(planFootprintPaint(previous, next).kind).toBe("recompute");
  });

  test("a detail change recomputes", () => {
    const previous = frame({ content: key({ lod: "auto" }) });
    const next = frame({ content: key({ lod: "text" }) });
    expect(planFootprintPaint(previous, next).kind).toBe("recompute");
  });

  test("a theme change recomputes", () => {
    const previous = frame({ content: key({ theme: "dark" }) });
    const next = frame({ content: key({ theme: "light" }) });
    expect(planFootprintPaint(previous, next).kind).toBe("recompute");
  });

  test("a new trade batch recomputes", () => {
    const previous = frame({ content: key({ rev: 7 }) });
    const next = frame({ content: key({ rev: 8 }) });
    expect(planFootprintPaint(previous, next).kind).toBe("recompute");
  });

  test("a narrower bar (zoom) recomputes", () => {
    const previous = frame({ content: key({ pitch: 12 }) });
    const next = frame({ content: key({ pitch: 9 }) });
    expect(planFootprintPaint(previous, next).kind).toBe("recompute");
  });
});
