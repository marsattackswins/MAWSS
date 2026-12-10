import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { registerChart, unregisterChart } from "@/lib/chart-registry";
import { createStudy } from "@/lib/studies";
import { nativeInputs, velaInputsToStudySettings } from "@/lib/vela-indicators";
import { applyTemplate, getTemplates, removeTemplate, saveTemplate } from "@/lib/vela-templates";
import { useAppStore } from "@/lib/store";
import type { Store } from "@/lib/store";
import type { IndicatorId, IndicatorInstance, PaneNative } from "@/types";

/**
 * Stage (b) — template capture COMPLETENESS.
 *
 * A template must capture every indicator category the chart can carry:
 *  - MAWS-managed studies (every type), with their full settings;
 *  - Vela-native indicators, with inputs AND props AND visibility;
 *  - script/Pine indicators (the cell `ext` bag, never the ledger);
 *  - volume (a native the workspace auto-adds).
 *
 * The test saves a template on a fully-configured pane, simulates a reload
 * (module cache cleared, templates re-read from localStorage), applies it to a
 * fresh pane, and compares every captured setting exactly.
 */

const TEMPLATE_STORAGE_KEY = "maws.vela-templates";
const templateStorage = new Map<string, string>();
let originalWindow: PropertyDescriptor | undefined;

type StubHandle = {
  vela: {
    renderer: {
      applyConfig: ReturnType<typeof jest.fn>;
      getConfig: () => unknown;
    };
    indicators: () => unknown[];
    addNativeIndicator: (type: string, options: { inputs: Record<string, unknown> }) => unknown;
  };
  getTemplatePrefs?: () => Record<string, boolean>;
  applyTemplatePrefs?: ReturnType<typeof jest.fn>;
  getTemplateScripts?: () => unknown[];
  applyTemplateScripts?: ReturnType<typeof jest.fn>;
};

function seedPanes(count: number) {
  const panes = Array.from({ length: count }, (_, i) => ({
    id: `pane-${i}`,
    symbol: `S${i}`,
    timeframe: "1m",
    studies: [],
    drawings: [],
  })) as unknown as Store["panes"];
  useAppStore.setState({ panes, layoutCount: count as never, activePaneId: "pane-0" });
}

function sourceHandle(config: Record<string, unknown>, extra: Partial<StubHandle> = {}): StubHandle {
  return {
    vela: {
      renderer: { applyConfig: jest.fn(), getConfig: () => config },
      indicators: () => [],
      addNativeIndicator: () => null,
    },
    ...extra,
  };
}

/** Target handle that records the natives/scripts/prefs a template apply pushes. */
function targetHandle() {
  const added: PaneNative[] = [];
  const handle: StubHandle = {
    vela: {
      renderer: { applyConfig: jest.fn(), getConfig: () => ({}) },
      indicators: () => [],
      addNativeIndicator: (type: string, options: { inputs: Record<string, unknown> }) => {
        const record = {
          nativeType: type,
          visible: true,
          inputs: options.inputs,
          props: {} as Record<string, unknown>,
          inputValues: () => record.inputs,
          propValues: () => record.props,
          setInputs: (next: Record<string, unknown>) => {
            record.inputs = next;
          },
          setProps: (next: Record<string, unknown>) => {
            record.props = next;
          },
          setVisible: (visible: boolean) => {
            record.visible = visible;
          },
          remove: () => {},
        };
        added.push({ type, inputs: options.inputs as PaneNative["inputs"] });
        return record;
      },
    },
    getTemplatePrefs: () => ({
      watermark: true,
      replayWatermark: false,
      indicatorTitles: true,
      indicatorValues: true,
    }),
    applyTemplatePrefs: jest.fn(),
    getTemplateScripts: () => [],
    applyTemplateScripts: jest.fn(),
  };
  return { handle, added };
}

const MANAGED_TYPES: IndicatorId[] = ["vwap", "ema", "bb", "rsi", "stoch", "atr", "adx"];

function managedStudies(): IndicatorInstance[] {
  return [
    createStudy("vwap", {
      anchorPeriod: "week",
      source: "ohlc4",
      color: "#778899",
      opacity: 65,
      lineWidth: 4,
      lineStyle: "dashed",
      hideOn1DOrAbove: true,
    }),
    createStudy("ema", {
      period: 34,
      source: "hl2",
      offset: 2,
      smoothingType: "ema",
      color: "#112233",
      opacity: 40,
      lineWidth: 3,
      lineStyle: "dashed",
    }),
    createStudy("bb", {
      period: 21,
      mult: 2.5,
      basis: { color: "#010203", opacity: 55, lineWidth: 2, lineStyle: "dotted" },
      upper: { color: "#040506", opacity: 45, lineWidth: 3, lineStyle: "dashed" },
      lower: { color: "#070809", opacity: 35, lineWidth: 4, lineStyle: "solid" },
      basisVisible: false,
      upperVisible: true,
      lowerVisible: false,
      backgroundVisible: false,
      backgroundColor: "#0a0b0c",
      backgroundOpacity: 30,
    }),
    createStudy("rsi", {
      period: 21,
      color: "#445566",
      opacity: 70,
      lineWidth: 2,
      lineStyle: "dashed",
      upperLevel: 75,
      lowerLevel: 25,
    }),
    createStudy("stoch", {
      length: 21,
      kSmoothing: 3,
      dSmoothing: 5,
      k: { color: "#123123", opacity: 60, lineWidth: 2, lineStyle: "dotted" },
      d: { color: "#321321", opacity: 50, lineWidth: 1, lineStyle: "dashed" },
      kVisible: false,
      dVisible: true,
      upper: { color: "#abcabc", opacity: 25, lineWidth: 1, lineStyle: "dashed", level: 85, visible: false },
      middle: { color: "#defdef", opacity: 20, lineWidth: 1, lineStyle: "dotted", level: 50, visible: true },
      lower: { color: "#fedfed", opacity: 15, lineWidth: 2, lineStyle: "dashed", level: 15, visible: true },
      backgroundVisible: true,
      backgroundColor: "#556677",
      backgroundOpacity: 40,
    }),
    createStudy("atr", {
      period: 21,
      color: "#8899aa",
      opacity: 60,
      lineStyle: "dotted",
    }, true),
    createStudy("adx", {
      period: 30,
      color: "#aabbcc",
      opacity: 80,
      showMidline: false,
    }),
  ];
}

const NATIVES: PaneNative[] = [
  {
    type: "macd",
    inputs: { fastLength: 12, slowLength: 26, color: "#123456" },
    props: { precision: 3, display: "line" },
  },
  {
    type: "volume",
    inputs: { upColor: "#00ff00", downColor: "#ff0000" },
    hidden: false,
  },
];

const SCRIPTS = [
  {
    id: "pine:alpha",
    name: "My Pine",
    script: "//@version=5\nindicator(\"My Pine\", overlay = true)",
    inputs: { length: 9 },
    props: { precision: 2 },
    hidden: true,
  },
];

beforeEach(() => {
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => templateStorage.get(key) ?? null,
        setItem: (key: string, value: string) => templateStorage.set(key, value),
        removeItem: (key: string) => templateStorage.delete(key),
      },
      // The zustand persist writer debounces through `window.setTimeout`.
      setTimeout: (fn: () => void, ms?: number) =>
        globalThis.setTimeout(fn, ms) as unknown as number,
    },
  });
  templateStorage.clear();
  seedPanes(4);
  useAppStore.setState({ activePaneId: "pane-0" });
});

afterEach(() => {
  for (const t of [...getTemplates()]) removeTemplate(t.id);
  for (const id of ["pane-0", "pane-1"]) unregisterChart(id);
  seedPanes(12);
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("chart template capture completeness", () => {
  it("captures every indicator category, survives a reload, and applies every setting exactly", async () => {
    const studies = managedStudies();
    const panes = useAppStore.getState().panes.map((pane) =>
      pane.id === "pane-0" ? { ...pane, studies, natives: NATIVES } : pane,
    );
    useAppStore.setState({ panes, activePaneId: "pane-0" });
    registerChart(
      "pane-0",
      sourceHandle(
        { version: 1, candles: { bodyVisible: false } },
        {
          getTemplateScripts: () => SCRIPTS,
          getTemplatePrefs: () => ({
            watermark: true,
            replayWatermark: false,
            indicatorTitles: true,
            indicatorValues: true,
          }),
        },
      ) as never,
    );

    expect(saveTemplate("every indicator")).toBe(true);
    const saved = getTemplates().find((template) => template.name === "every indicator");
    expect(saved).toBeDefined();
    expect(saved?.indicators?.studies).toHaveLength(MANAGED_TYPES.length);
    expect(saved?.indicators?.studies.map((study) => study.type)).toEqual(MANAGED_TYPES);
    expect(saved?.indicators?.natives).toEqual(NATIVES);
    expect(saved?.scripts).toEqual(SCRIPTS);

    // ── simulated reload: templates and store rebuilt from browser storage ──
    jest.resetModules();
    const storeModule = await import("@/lib/store");
    const registry = await import("@/lib/chart-registry");
    const templates = await import("@/lib/vela-templates");

    const reloaded = templates.getTemplates().find((template) => template.name === "every indicator");
    expect(reloaded).toEqual(expect.objectContaining({ id: saved!.id, name: "every indicator" }));
    expect(reloaded?.indicators?.studies).toHaveLength(MANAGED_TYPES.length);
    expect(reloaded?.indicators?.studies.map((study) => study.type)).toEqual(MANAGED_TYPES);
    expect(reloaded?.indicators?.natives).toEqual(NATIVES);
    expect(reloaded?.scripts).toEqual(SCRIPTS);
    const stored = (
      JSON.parse(templateStorage.get(TEMPLATE_STORAGE_KEY) ?? "{}") as { templates?: unknown[] }
    ).templates;
    expect(stored).toContainEqual(expect.objectContaining({ scripts: SCRIPTS }));

    // Fresh target pane with its own (different) indicators that must be replaced.
    const targetPanes = storeModule.useAppStore.getState().panes.map((pane) =>
      pane.id === "pane-1"
        ? {
            ...pane,
            studies: [createStudy("ema", { period: 200 })],
            natives: [{ type: "rsi", inputs: { length: 50 } }],
          }
        : pane,
    );
    storeModule.useAppStore.setState({ panes: targetPanes, activePaneId: "pane-1" });

    const { handle, added } = targetHandle();
    registry.registerChart("pane-1", handle as never);

    expect(templates.applyTemplate(reloaded!.id, "pane-1")).toBe(true);

    const applied = storeModule.useAppStore.getState().panes.find((pane) => pane.id === "pane-1");
    expect(applied?.studies.map(({ id: _id, ...rest }) => rest)).toEqual(
      studies.map(({ id: _id, ...rest }) => rest),
    );
    expect(applied?.natives).toEqual(NATIVES);
    expect(added).toEqual(NATIVES.map(({ type, inputs }) => ({ type, inputs })));
    expect(handle.applyTemplateScripts).toHaveBeenCalledWith(SCRIPTS);
    expect(handle.applyTemplatePrefs).toHaveBeenCalledWith({
      watermark: true,
      replayWatermark: false,
      indicatorTitles: true,
      indicatorValues: true,
    });
  });

  it("falls back to the persisted ext bag when the host has no live script seam", () => {
    const panes = useAppStore.getState().panes.map((pane) =>
      pane.id === "pane-0"
        ? {
            ...pane,
            studies: [],
            velaState: {
              ext: {
                "maws.pine.indicators": { scripts: SCRIPTS },
              },
            },
          }
        : pane,
    );
    useAppStore.setState({ panes, activePaneId: "pane-0" });
    registerChart("pane-0", sourceHandle({ version: 1 }) as never);

    expect(saveTemplate("ext scripts")).toBe(true);
    expect(getTemplates().find((template) => template.name === "ext scripts")?.scripts).toEqual(SCRIPTS);
  });

  it("round-trips every mapped managed-indicator setting through nativeInputs and back", () => {
    const studies = managedStudies();
    for (const study of studies) {
      const inputs = nativeInputs(study);
      const back = velaInputsToStudySettings(study.type, inputs as Record<string, unknown>);
      const settings = study.settings as Record<string, unknown>;

      // Calculation parameters always survive.
      if ("period" in settings) expect(back["period"]).toBe(settings["period"]);
      if ("length" in settings) expect(back["length"]).toBe(settings["length"]);
      if ("source" in settings) expect(back["source"]).toBe(settings["source"]);

      // Colors round-trip through the color+opacity composition.
      if (typeof settings["color"] === "string") {
        expect(back["color"]).toBe(settings["color"]);
        expect(back["opacity"]).toBe(settings["opacity"]);
      }

      switch (study.type) {
        case "ema":
          expect(back).toMatchObject({
            smoothingType: "ema",
            offset: 2,
            lineWidth: 3,
          });
          break;
        case "bb":
          expect(back["basis"]).toMatchObject(settings["basis"] as object);
          expect(back["upper"]).toMatchObject(settings["upper"] as object);
          expect(back["lower"]).toMatchObject(settings["lower"] as object);
          expect(back).toMatchObject({
            mult: 2.5,
            backgroundColor: "#0a0b0c",
            backgroundOpacity: 0,
            backgroundVisible: false,
          });
          break;
        case "rsi":
          expect(back).toMatchObject({ upperLevel: 75, lowerLevel: 25, lineWidth: 2 });
          break;
        case "stoch":
          // Vela's Stochastic exposes no width inputs; color/opacity/style round-trip.
          expect(back["k"]).toMatchObject({ color: "#123123", opacity: 60, lineStyle: "dotted" });
          expect(back["d"]).toMatchObject({ color: "#321321", opacity: 50, lineStyle: "dashed" });
          expect(back).toMatchObject({ kSmoothing: 3, dSmoothing: 5, kVisible: false, dVisible: true });
          expect(back["upper"]).toMatchObject({ level: 85, visible: false });
          expect(back["middle"]).toMatchObject({ level: 50, visible: true });
          expect(back["lower"]).toMatchObject({ level: 15, visible: true });
          expect(back).toMatchObject({ backgroundColor: "#556677", backgroundOpacity: 40, backgroundVisible: true });
          break;
        case "atr":
          expect(back["lineStyle"]).toBeUndefined(); // ATR has no style input in Vela
          break;
        case "adx":
        case "vwap":
          expect(back).toMatchObject({});
          break;
        default:
          break;
      }
    }

    expect(velaInputsToStudySettings("adx", { diLength: 30, color: "#aabbcc", showMidline: false })).toMatchObject({
      period: 30,
      color: "#aabbcc",
      showMidline: false,
    });
    expect(
      velaInputsToStudySettings("vwap", { anchor: "Week", source: "OHLC4", bullColor: "#778899" }),
    ).toMatchObject({ anchorPeriod: "week", source: "ohlc4", color: "#778899" });
  });
});
