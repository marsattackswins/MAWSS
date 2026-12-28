import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_UI_FONT_SCALE,
  normalizeAppSettings,
  normalizeUiFontScale,
  UI_FONT_SCALE_MAX,
  UI_FONT_SCALE_MIN,
  UI_FONT_SCALE_STEP,
} from "@/lib/app-theme";

describe("normalizeUiFontScale", () => {
  it("defaults to 100", () => {
    expect(DEFAULT_APP_SETTINGS.uiFontScale).toBe(DEFAULT_UI_FONT_SCALE);
    expect(DEFAULT_UI_FONT_SCALE).toBe(100);
    expect(normalizeUiFontScale(undefined)).toBe(100);
    expect(normalizeUiFontScale("large")).toBe(100);
    expect(normalizeUiFontScale(NaN)).toBe(100);
  });

  it("clamps to the slider range and snaps to its 5% step", () => {
    expect(UI_FONT_SCALE_STEP).toBe(5);
    expect(normalizeUiFontScale(0)).toBe(UI_FONT_SCALE_MIN);
    expect(normalizeUiFontScale(999)).toBe(UI_FONT_SCALE_MAX);
    expect(normalizeUiFontScale(112)).toBe(110);
    expect(normalizeUiFontScale(113)).toBe(115);
    expect(normalizeUiFontScale(105)).toBe(105);
  });

  it("is restored by normalizeAppSettings for old saved settings", () => {
    const { uiFontScale, ...legacy } = DEFAULT_APP_SETTINGS;
    void uiFontScale;
    expect(normalizeAppSettings(legacy).uiFontScale).toBe(100);
    expect(normalizeAppSettings({ ...legacy, uiFontScale: 120 }).uiFontScale).toBe(120);
  });
});
