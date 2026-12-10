import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { registerChart, unregisterChart } from "@/lib/chart-registry";
import { getTemplates, removeTemplate, applyTemplate, saveTemplate } from "@/lib/vela-templates";
import { whenIndicatorSyncSettles } from "@/lib/vela-indicators";
import { stripThemeOwnedConfigColors } from "@/lib/vela-chart-settings";
import { createStudy } from "@/lib/studies";
import { useAppStore } from "@/lib/store";
import type { Store } from "@/lib/store";
import type { PaneNative } from "@/types";

/**
 * Stage (c) — template apply is DETERMINISTIC.
 *
 * A template is authoritative: it replaces the renderer config (no additive
 * leftovers), applies every indicator/pref category (an absent category clears),
 * and re-applying it converges on the same handles instead of churning ids.
 */

const STORAGE_KEY = "maws.vela-templates";
const storage = new Map<string, string>();
let originalWindow: PropertyDescriptor | undefined;

type FakeHandle = {
  id: string;
  nativeType: string;
  visible: boolean;
  inputs: Record<string, unknown>;
  props: Record<string, unknown>;
  inputValues: () => Record<string, unknown>;
  propValues: () => Record<string, unknown>;
  setInputs: (next: Record<string, unknown>) => void;
  setProps: (next: Record<string, unknown>) => void;
  setVisible: (visible: boolean) => void;
  remove: () => void;
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeHandle(id: string, type: string, inputs: Record<string, unknown>, list: FakeHandle[]): FakeHandle {
  const handle: FakeHandle = {
    id,
    nativeType: type,
    visible: true,
    inputs: { ...inputs },
    props: {},
    inputValues: () => ({ ...handle.inputs }),
    propValues: () => ({ ...handle.props }),
    setInputs: (next) => {
      handle.inputs = { ...handle.inputs, ...next };
    },
    setProps: (next) => {
      handle.props = { ...handle.props, ...next };
    },
    setVisible: (visible) => {
      handle.visible = visible;
    },
    remove: () => {
      const at = list.indexOf(handle);
      if (at >= 0) list.splice(at, 1);
    },
  };
  return handle;
}

function fakeChart(config: Record<string, unknown> = {}) {
  const handles: FakeHandle[] = [];
  let seq = 0;
  const renderer = {
    state: clone(config),
    getConfig: () => clone(renderer.state),
    applyConfig: jest.fn((patch: unknown) => {
      renderer.state = { ...renderer.state, ...(patch as Record<string, unknown>) };
    }),
    replaceConfig: jest.fn((doc: unknown) => {
      renderer.state = clone(doc as Record<string, unknown>);
    }),
  };
  const vela = {
    renderer,
    getVisibleRange: () => ({ from: 0, to: 1 }),
    on: () => () => undefined,
    indicators: () => handles,
    addNativeIndicator: (type: string, options?: { inputs?: Record<string, unknown> }) => {
      const existing = type === "volume" ? handles.find((h) => h.nativeType === "volume") : undefined;
      if (existing) {
        if (options?.inputs) existing.setInputs(options.inputs);
        return existing;
      }
      const handle = makeHandle(`live-${++seq}`, type, options?.inputs ?? {}, handles);
      handles.push(handle);
      return handle;
    },
  };
  return { vela, handles, renderer };
}

/** Target stub for the categories that live on the host seams. */
function seamHandle() {
  return {
    getTemplateScripts: () => [],
    applyTemplateScripts: jest.fn(),
    applyTemplatePrefs: jest.fn(),
  };
}

function seedPanes(count: number) {
  const panes = Array.from({ length: count }, (_, i) => ({
    id: `pane-${i}`,
    symbol: `S${i}`,
    timeframe: "1m",
    studies: [],
    natives: [],
  })) as unknown as Store["panes"];
  useAppStore.setState({ panes, layoutCount: count as never, activePaneId: "pane-0" });
}

const TEMPLATE_CONFIG = {
  version: 1,
  candles: { upColor: "#abcdef" },
  chartTypes: { demo: { levels: 5 } },
  marks: { visible: true, groups: { events: true } },
  panes: { heightWeights: { price: 0.4 } },
  stacking: { candles: 0, series: { keep: 3 } },
};

const PREFS = {
  watermark: false,
  replayWatermark: true,
  indicatorTitles: false,
  indicatorValues: true,
};

const SCRIPTS = [
  {
    id: "pine:one",
    name: "One",
    script: "//@version=5\nindicator(\"One\")",
    inputs: { length: 4 },
  },
];

beforeEach(() => {
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
      setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms) as unknown as number,
    },
  });
  storage.clear();
  seedPanes(4);
});

afterEach(() => {
  for (const template of [...getTemplates()]) removeTemplate(template.id);
  for (const id of ["pane-0", "pane-1", "pane-2"]) unregisterChart(id);
  seedPanes(12);
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("chart template apply determinism", () => {
  it("replaces the config and leaves nothing the template does not name", () => {
    const source = {
      vela: {
        renderer: { applyConfig: jest.fn(), getConfig: () => TEMPLATE_CONFIG },
        indicators: () => [],
        addNativeIndicator: () => null,
      },
    };
    const { vela, renderer } = fakeChart({
      version: 1,
      chartTypes: { old: { levels: 1 } },
      marks: { visible: false, groups: { gone: true } },
      panes: { heightWeights: { price: 9, extra: 1 } },
      stacking: { candles: 0, series: { stale: 2 } },
    });
    registerChart("pane-0", source as never);
    registerChart("pane-1", { vela } as never);

    expect(saveTemplate("authoritative")).toBe(true);
    const template = getTemplates().find((entry) => entry.name === "authoritative");
    expect(applyTemplate(template!.id, "pane-1")).toBe(true);

    const expected = stripThemeOwnedConfigColors(TEMPLATE_CONFIG);
    expect(renderer.replaceConfig).toHaveBeenCalledTimes(1);
    expect(renderer.applyConfig).not.toHaveBeenCalled();
    expect(renderer.state).toEqual(expected);

    // The additive bags carry ONLY the template's entries.
    expect(renderer.state.chartTypes).toEqual({ demo: { levels: 5 } });
    expect((renderer.state.marks as { groups: unknown }).groups).toEqual({ events: true });
    expect((renderer.state.panes as { heightWeights: unknown }).heightWeights).toEqual({ price: 0.4 });
    expect((renderer.state.stacking as { series: unknown }).series).toEqual({ keep: 3 });
  });

  it("applying the same template twice converges on the same state and handles", async () => {
    const studies = [createStudy("ema", { length: 9 }), createStudy("rsi", { period: 14 })];
    const natives: PaneNative[] = [{ type: "macd", inputs: { fastLength: 12, slowLength: 26 } }];
    const panes = useAppStore.getState().panes.map((pane) =>
      pane.id === "pane-0" ? { ...pane, studies, natives } : pane,
    );
    useAppStore.setState({ panes });
    const source = {
      vela: {
        renderer: { applyConfig: jest.fn(), getConfig: () => ({ version: 1 }) },
        indicators: () => [],
        addNativeIndicator: () => null,
      },
      getTemplatePrefs: () => PREFS,
      getTemplateScripts: () => SCRIPTS,
    };
    registerChart("pane-0", source as never);

    expect(saveTemplate("twice")).toBe(true);
    const template = getTemplates().find((entry) => entry.name === "twice")!;

    const { vela, handles } = fakeChart();
    const target = { ...seamHandle(), vela };
    registerChart("pane-1", target as never);

    const applyOnce = async () => {
      expect(applyTemplate(template.id, "pane-1")).toBe(true);
      await whenIndicatorSyncSettles(vela as never);
      const pane = useAppStore.getState().panes.find((entry) => entry.id === "pane-1");
      return {
        studies: pane?.studies.map(({ id, type, settings, hidden }) => ({ id, type, settings, hidden })),
        natives: pane?.natives,
        handles: handles
          .map((handle) => ({
            id: handle.id,
            type: handle.nativeType,
            inputs: handle.inputs,
            visible: handle.visible,
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      };
    };

    const first = await applyOnce();
    const second = await applyOnce();

    expect(first.studies).toHaveLength(2);
    expect(first.natives).toEqual(natives);
    expect(first.handles).toHaveLength(3); // 1 native + 2 managed studies
    expect(second).toEqual(first);
    expect(target.applyTemplatePrefs).toHaveBeenCalledTimes(2);
    expect(target.applyTemplatePrefs).toHaveBeenLastCalledWith(PREFS);
    expect(target.applyTemplateScripts).toHaveBeenCalledTimes(2);
    expect(target.applyTemplateScripts).toHaveBeenLastCalledWith(SCRIPTS);
    // No duplicate or stale managed handles.
    expect(new Set(handles.map((handle) => handle.id)).size).toBe(handles.length);
    expect(handles.filter((handle) => handle.nativeType === "moving-average")).toHaveLength(1);
    expect(handles.filter((handle) => handle.nativeType === "rsi")).toHaveLength(1);
  });

  it("clears indicator, script and pref categories the template omits", async () => {
    storage.set(
      STORAGE_KEY,
      JSON.stringify([{ id: "bare", name: "bare", config: { version: 1 }, createdAt: 1 }]),
    );
    jest.resetModules();
    const storeModule = await import("@/lib/store");
    const registry = await import("@/lib/chart-registry");
    const templates = await import("@/lib/vela-templates");

    const panes = Array.from({ length: 4 }, (_, i) => ({
      id: `pane-${i}`,
      symbol: `S${i}`,
      timeframe: "1m",
      studies:
        i === 1 ? [createStudy("ema", { period: 200 })] : [],
      natives: i === 1 ? [{ type: "macd", inputs: { fastLength: 1 } }] : [],
      velaState:
        i === 1
          ? { watermark: false, replayWatermark: false, indicatorTitles: false, indicatorValues: false }
          : undefined,
    }));
    storeModule.useAppStore.setState({
      panes: panes as unknown as Store["panes"],
      layoutCount: 4 as never,
      activePaneId: "pane-1",
    });

    const { vela } = fakeChart();
    const target = { ...seamHandle(), vela };
    registry.registerChart("pane-1", target as never);

    expect(templates.applyTemplate("bare", "pane-1")).toBe(true);
    await (await import("@/lib/vela-indicators")).whenIndicatorSyncSettles(vela as never);

    const applied = storeModule.useAppStore.getState().panes.find((pane) => pane.id === "pane-1");
    expect(applied?.studies).toEqual([]);
    expect(applied?.natives).toEqual([]);
    expect(target.applyTemplateScripts).toHaveBeenCalledWith([]);
    expect(target.applyTemplatePrefs).toHaveBeenCalledWith({
      watermark: true,
      replayWatermark: true,
      indicatorTitles: true,
      indicatorValues: true,
    });
    expect(applied?.velaState).toMatchObject({
      watermark: true,
      replayWatermark: true,
      indicatorTitles: true,
      indicatorValues: true,
    });
  });
});
