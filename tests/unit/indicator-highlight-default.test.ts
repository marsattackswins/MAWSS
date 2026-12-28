import { DEFAULT_CHART_SETTINGS } from "@/types";
import {
  indicatorHighlightFeature,
  isIndicatorHighlightOn,
} from "@/lib/vela-chart-settings";

describe("indicator crosshair highlight default", () => {
  it("is on by default in the persisted defaults", () => {
    expect(DEFAULT_CHART_SETTINGS.indicatorCrosshairHighlight).toBe(true);
    expect(DEFAULT_CHART_SETTINGS.indicatorCrosshairHighlightConfigured).toBe(false);
    expect(indicatorHighlightFeature(DEFAULT_CHART_SETTINGS)).toEqual({
      enabled: true,
      color: DEFAULT_CHART_SETTINGS.indicatorCrosshairHighlightColor,
    });
  });

  it("turns on legacy saved false values that were never set by the user", () => {
    const legacy = {
      indicatorCrosshairHighlight: false,
      indicatorCrosshairHighlightColor: "#ff000080",
    };
    expect(isIndicatorHighlightOn(legacy)).toBe(true);
    expect(indicatorHighlightFeature(legacy as never)).toEqual({
      enabled: true,
      color: "#ff000080",
    });
  });

  it("stays off after the user turns it off in settings", () => {
    const off = {
      ...DEFAULT_CHART_SETTINGS,
      indicatorCrosshairHighlight: false,
      indicatorCrosshairHighlightConfigured: true,
    };
    expect(isIndicatorHighlightOn(off)).toBe(false);
    expect(indicatorHighlightFeature(off).enabled).toBe(false);
  });

  it("falls back to the default color for legacy snapshots without one", () => {
    expect(indicatorHighlightFeature({ indicatorCrosshairHighlight: true } as never)).toEqual({
      enabled: true,
      color: DEFAULT_CHART_SETTINGS.indicatorCrosshairHighlightColor,
    });
  });
});
