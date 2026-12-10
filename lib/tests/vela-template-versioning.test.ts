import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { unregisterChart } from "@/lib/chart-registry";
import { stripThemeOwnedConfigColors } from "@/lib/vela-chart-settings";
import { createStudy } from "@/lib/studies";
import { useAppStore } from "@/lib/store";
import type { Store } from "@/lib/store";

/**
 * Stage (d) — template versioning and migration, end to end.
 *
 * Versioned storage loads old documents through the migration pipeline, keeps a
 * backup before the first rewrite, never downgrades a newer document, and says
 * which indicators an apply had to skip.
 */

const STORAGE_KEY = "maws.vela-templates";
const BACKUP_KEY = "maws.vela-templates.backup-v0";
const storage = new Map<string, string>();
let originalWindow: PropertyDescriptor | undefined;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type FakeHandle = {
  id: string;
  nativeType: string;
  visible: boolean;
  inputs: Record<string, unknown>;
  inputValues: () => Record<string, unknown>;
  propValues: () => Record<string, unknown>;
  setInputs: (next: Record<string, unknown>) => void;
  setProps: (next: Record<string, unknown>) => void;
  setVisible: (visible: boolean) => void;
  remove: () => void;
};

/** A live chart that refuses the native types it does not know. */
function fakeChart(options: { refuse?: string[]; config?: Record<string, unknown> } = {}) {
  const handles: FakeHandle[] = [];
  const added: string[] = [];
  const refuse = new Set(options.refuse ?? []);
  let seq = 0;
  const renderer = {
    state: clone(options.config ?? {}),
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
    indicators: () => handles,
    addNativeIndicator: (type: string, inputs?: { inputs?: Record<string, unknown> }) => {
      if (refuse.has(type)) throw new Error(`unknown native indicator: ${type}`);
      added.push(type);
      const handle: FakeHandle = {
        id: `live-${++seq}`,
        nativeType: type,
        visible: true,
        inputs: { ...(inputs?.inputs ?? {}) },
        inputValues: () => ({ ...handle.inputs }),
        propValues: () => ({}),
        setInputs: (next) => {
          handle.inputs = { ...next };
        },
        setProps: () => undefined,
        setVisible: (visible) => {
          handle.visible = visible;
        },
        remove: () => {
          const at = handles.indexOf(handle);
          if (at >= 0) handles.splice(at, 1);
        },
      };
      handles.push(handle);
      return handle;
    },
  };
  const showTemplateWarning = jest.fn();
  return { handle: { vela, showTemplateWarning } as never, renderer, added, showTemplateWarning };
}

/** A pane that can save a template (config + prefs seams, no live indicators). */
function sourceHandle(config: Record<string, unknown>) {
  return {
    vela: {
      renderer: { getConfig: () => config, applyConfig: jest.fn() },
      indicators: () => [],
      addNativeIndicator: () => null,
    },
    getTemplatePrefs: () => ({
      watermark: true,
      replayWatermark: true,
      indicatorTitles: true,
      indicatorValues: true,
    }),
    getTemplateScripts: () => [],
  } as never;
}

/**
 * Load the template stack against fresh modules, so storage is read again the
 * way an app start reads it.
 */
async function modules() {
  jest.resetModules();
  const storeModule = await import("@/lib/store");
  const registry = await import("@/lib/chart-registry");
  const templates = await import("@/lib/vela-templates");
  const panes = Array.from({ length: 4 }, (_, i) => ({
    id: `pane-${i}`,
    symbol: `S${i}`,
    timeframe: "1m",
    studies: [],
    natives: [],
    drawings: [],
  }));
  storeModule.useAppStore.setState({
    panes: panes as unknown as Store["panes"],
    layoutCount: 4 as never,
    activePaneId: "pane-0",
  });
  return { storeModule, registry, templates };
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
      // The zustand persist writer debounces through `window.setTimeout`.
      setTimeout: (fn: () => void, ms?: number) =>
        globalThis.setTimeout(fn, ms) as unknown as number,
    },
  });
  storage.clear();
  seedPanes(4);
});

afterEach(() => {
  for (const id of ["pane-0", "pane-1", "pane-2"]) unregisterChart(id);
  seedPanes(12);
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("chart template versioning", () => {
  it("migrates a template saved before versioning and applies it", async () => {
    const raw = JSON.stringify([
      {
        id: "v0",
        name: "legacy",
        config: { version: 1, candles: { upColor: "#010101" } },
        indicators: {
          // Bare type strings were the pre-stage-b ledger shape.
          studies: [{ type: "ema", settings: { period: 21 } }, "rsi"],
          natives: ["volume", { type: "macd", inputs: { fastLength: 5 } }],
        },
        createdAt: 7,
      },
    ]);
    storage.set(STORAGE_KEY, raw);

    const { registry, templates, storeModule } = await modules();
    const loaded = templates.getTemplates()[0];

    expect(loaded.templateVersion).toBe(1);
    expect(loaded.issues).toBeUndefined();
    expect(loaded.indicators?.studies.map((study) => study.type)).toEqual(["ema", "rsi"]);
    expect(loaded.indicators?.studies[1].settings).toEqual({});
    expect(loaded.indicators?.natives).toEqual([
      { type: "volume", inputs: {} },
      { type: "macd", inputs: { fastLength: 5 } },
    ]);
    // The raw value is kept before any rewrite happens.
    expect(storage.get(BACKUP_KEY)).toBe(raw);

    const chart = fakeChart();
    registry.registerChart("pane-1", chart.handle);
    expect(templates.applyTemplate("v0", "pane-1")).toBe(true);

    const applied = storeModule.useAppStore
      .getState()
      .panes.find((pane) => pane.id === "pane-1");
    expect(applied?.studies.map((study) => study.type)).toEqual(["ema", "rsi"]);
    expect(applied?.natives).toEqual(loaded.indicators?.natives);
    expect(chart.renderer.replaceConfig).toHaveBeenCalledWith(
      stripThemeOwnedConfigColors({ version: 1, candles: { upColor: "#010101" } }),
    );
    expect(chart.added).toEqual(["volume", "macd"]);
    expect(chart.showTemplateWarning).not.toHaveBeenCalled();
  });

  it("applies the valid part and reports the indicators it had to skip", async () => {
    storage.set(
      STORAGE_KEY,
      JSON.stringify({
        templateVersion: 1,
        templates: [
          {
            id: "mixed",
            name: "mixed",
            templateVersion: 1,
            config: { version: 1 },
            indicators: {
              studies: [
                { type: "ema", settings: { period: 9 } },
                { type: "supertrend", settings: { length: 10 } },
              ],
              natives: [
                { type: "macd", inputs: { fastLength: 1 } },
                { type: "brand-new-native", inputs: {} },
              ],
            },
            createdAt: 3,
          },
        ],
      }),
    );

    const { registry, templates, storeModule } = await modules();
    const loaded = templates.getTemplates()[0];

    // The unknown study type is kept on the template, not dropped in silence.
    expect(loaded.unsupportedIndicators).toEqual(["supertrend"]);
    expect(loaded.issues?.join(" ")).toContain("supertrend");
    expect(loaded.original).toEqual(expect.objectContaining({ id: "mixed" }));

    const chart = fakeChart({ refuse: ["brand-new-native"] });
    registry.registerChart("pane-1", chart.handle);
    expect(templates.applyTemplate("mixed", "pane-1")).toBe(true);

    const applied = storeModule.useAppStore
      .getState()
      .panes.find((pane) => pane.id === "pane-1");
    expect(applied?.studies.map((study) => study.type)).toEqual(["ema"]);
    expect(chart.added).toEqual(["macd"]);
    expect(chart.showTemplateWarning).toHaveBeenCalledTimes(1);
    const message = chart.showTemplateWarning.mock.calls[0][0] as string;
    expect(message).toContain("supertrend");
    expect(message).toContain("brand-new-native");
  });

  it("loads the good templates when one stored entry is corrupt", async () => {
    storage.set(
      STORAGE_KEY,
      JSON.stringify({
        templateVersion: 1,
        templates: [
          { id: "bad", name: "bad", templateVersion: 1, config: "not-a-document" },
          null,
          "junk",
          { id: "good", name: "good", templateVersion: 1, config: { version: 1 }, createdAt: 2 },
        ],
      }),
    );

    const { templates } = await modules();
    expect(templates.getTemplates().map((template) => template.id)).toEqual(["good"]);
  });

  it("writes the backup key once, before the first rewrite", async () => {
    const raw = JSON.stringify([{ id: "keep", name: "keep", config: { version: 1 }, createdAt: 1 }]);
    storage.set(STORAGE_KEY, raw);

    const first = await modules();
    first.templates.getTemplates();
    expect(storage.get(BACKUP_KEY)).toBe(raw);

    first.registry.registerChart(
      "pane-0",
      sourceHandle({ version: 1, candles: { upColor: "#222222" } }),
    );
    expect(first.templates.saveTemplate("fresh")).toBe(true);
    const rewritten = JSON.parse(storage.get(STORAGE_KEY) ?? "{}") as {
      templateVersion: number;
      templates: unknown[];
    };
    expect(rewritten.templateVersion).toBe(1);
    expect(rewritten.templates).toHaveLength(2);
    // The rewrite did not touch the backup.
    expect(storage.get(BACKUP_KEY)).toBe(raw);

    const second = await modules();
    second.templates.getTemplates();
    expect(storage.get(BACKUP_KEY)).toBe(raw);
  });

  it("leaves a newer-version document untouched and loads it read-only", async () => {
    const newer = JSON.stringify({
      templateVersion: 9,
      templates: [
        { id: "future", name: "future", templateVersion: 9, config: { version: 1 }, createdAt: 4 },
      ],
    });
    storage.set(STORAGE_KEY, newer);

    const { registry, templates } = await modules();
    const loaded = templates.getTemplates();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].readOnly).toBe(true);
    expect(loaded[0].templateVersion).toBe(9);

    registry.registerChart("pane-0", sourceHandle({ version: 1 }));
    expect(templates.saveTemplate("blocked")).toBe(false);
    templates.removeTemplate("future");
    expect(templates.getTemplates()).toHaveLength(1);
    expect(storage.get(STORAGE_KEY)).toBe(newer);
    expect(storage.get(BACKUP_KEY)).toBeUndefined();
  });

  it("round-trips save, reload, migrate and apply", async () => {
    const first = await modules();
    const studies = [createStudy("ema", { period: 34 }), createStudy("rsi", { period: 7 }, true)];
    const natives = [{ type: "macd", inputs: { fastLength: 3 } }];
    first.storeModule.useAppStore.setState({
      panes: first.storeModule.useAppStore
        .getState()
        .panes.map((pane) => (pane.id === "pane-0" ? { ...pane, studies, natives } : pane)),
    });
    first.registry.registerChart("pane-0", sourceHandle({ version: 1, grid: { color: "#123123" } }));
    expect(first.templates.saveTemplate("round trip")).toBe(true);

    const second = await modules();
    const reloaded = second.templates.getTemplates().find((t) => t.name === "round trip");
    expect(reloaded?.templateVersion).toBe(1);

    const chart = fakeChart();
    second.registry.registerChart("pane-1", chart.handle);
    expect(second.templates.applyTemplate(reloaded!.id, "pane-1")).toBe(true);

    const applied = second.storeModule.useAppStore
      .getState()
      .panes.find((pane) => pane.id === "pane-1");
    expect(applied?.studies.map(({ type, settings, hidden }) => ({ type, settings, hidden }))).toEqual(
      studies.map(({ type, settings, hidden }) => ({ type, settings, hidden })),
    );
    expect(applied?.natives).toEqual(natives);
    expect(chart.renderer.replaceConfig).toHaveBeenCalled();
  });
});
