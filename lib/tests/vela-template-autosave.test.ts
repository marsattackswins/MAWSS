import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { unregisterChart } from "@/lib/chart-registry";
import { createStudy } from "@/lib/studies";
import { useAppStore } from "@/lib/store";
import type { Store } from "@/lib/store";

/**
 * Stage (e) — template auto-save and overwrite safety.
 *
 * A pane remembers its active template, the menu sees when the chart drifted
 * from it, Update overwrites it (with ONE previous version kept), and the
 * optional auto-update writes once per burst — never during an apply, never to
 * a read-only store, never over a Needs-attention template without a person.
 */

const STORAGE_KEY = "maws.vela-templates";
const storage = new Map<string, string>();
const writes: string[] = [];
let originalWindow: PropertyDescriptor | undefined;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const DEFAULT_PREFS = {
  watermark: true,
  replayWatermark: true,
  indicatorTitles: true,
  indicatorValues: true,
};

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

/** A live chart whose config, prefs and scripts a template can capture. */
function fakeChart() {
  let config: Record<string, unknown> = { version: 1, candles: { upColor: "#111111" } };
  let prefs = { ...DEFAULT_PREFS };
  let scripts: unknown[] = [];
  const handles: FakeHandle[] = [];
  let seq = 0;
  const renderer = {
    getConfig: () => clone(config),
    applyConfig: jest.fn((patch: unknown) => {
      config = { ...config, ...(patch as Record<string, unknown>) };
    }),
    replaceConfig: jest.fn((doc: unknown) => {
      config = clone(doc as Record<string, unknown>);
    }),
  };
  const vela = {
    renderer,
    indicators: () => handles,
    addNativeIndicator: (type: string, options?: { inputs?: Record<string, unknown> }) => {
      const handle: FakeHandle = {
        id: `live-${++seq}`,
        nativeType: type,
        visible: true,
        inputs: { ...(options?.inputs ?? {}) },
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
  return {
    handle: {
      vela,
      getTemplatePrefs: () => ({ ...prefs }),
      applyTemplatePrefs: (next: typeof DEFAULT_PREFS) => {
        prefs = { ...next };
      },
      getTemplateScripts: () => clone(scripts),
      applyTemplateScripts: (next: unknown[]) => {
        scripts = clone(next);
      },
    } as never,
    renderer,
  };
}

async function modules() {
  jest.resetModules();
  const storeModule = await import("@/lib/store");
  const registry = await import("@/lib/chart-registry");
  const templates = await import("@/lib/vela-templates");
  const seeded = Array.from({ length: 4 }, (_, i) => ({
    id: `pane-${i}`,
    symbol: `S${i}`,
    timeframe: "1m",
    studies: i === 0 ? [createStudy("ema", { color: "#111111" })] : [],
    natives: [],
    drawings: [],
  }));
  storeModule.useAppStore.setState({
    panes: seeded as unknown as Store["panes"],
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
        setItem: jest.fn((key: string, value: string) => {
          writes.push(key);
          storage.set(key, value);
        }),
        removeItem: (key: string) => storage.delete(key),
      },
      setTimeout: (fn: () => void, ms?: number) =>
        globalThis.setTimeout(fn, ms) as unknown as number,
      alert: jest.fn(),
      confirm: jest.fn(() => true),
      prompt: jest.fn(() => "base"),
    },
  });
  storage.clear();
  writes.length = 0;
  seedPanes(4);
});

afterEach(() => {
  jest.useRealTimers();
  for (const id of ["pane-0", "pane-1", "pane-2"]) unregisterChart(id);
  seedPanes(12);
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

function templateWrites(): number {
  return writes.filter((key) => key === STORAGE_KEY).length;
}

/** Apply-free setup: a saved "base" template on pane-0 with one EMA. */
async function savedTemplate() {
  const { storeModule, registry, templates } = await modules();
  const chart = fakeChart();
  registry.registerChart("pane-0", chart.handle);
  expect(templates.saveTemplate("base")).toBe(true);
  const template = templates.getTemplates()[0];
  return { storeModule, registry, templates, chart, template };
}

function editColor(
  storeModule: Awaited<ReturnType<typeof modules>>["storeModule"],
  color: string,
): void {
  const pane = storeModule.useAppStore.getState().panes.find((entry) => entry.id === "pane-0")!;
  const study = pane.studies[0];
  storeModule.useAppStore
    .getState()
    .updateStudySettings(study.id, { ...study.settings, color }, "pane-0");
}

function storedColor(): string | undefined {
  const envelope = JSON.parse(storage.get(STORAGE_KEY) ?? "{}") as {
    templates?: Array<{
      indicators?: { studies?: Array<{ settings?: { color?: string } }> };
    }>;
  };
  return envelope.templates?.[0]?.indicators?.studies?.[0]?.settings?.color;
}

describe("chart template auto-save", () => {
  it("marks the template modified after an edit and clears it on the next apply", async () => {
    const { storeModule, templates, template } = await savedTemplate();

    expect(templates.isTemplateModified("pane-0")).toBe(false);

    editColor(storeModule, "#ff0000");
    expect(templates.isTemplateModified("pane-0")).toBe(true);

    expect(templates.applyTemplate(template.id, "pane-0")).toBe(true);
    expect(templates.isTemplateModified("pane-0")).toBe(false);
  });

  it("overwrites the template, keeps one previous version and restores it", async () => {
    const { storeModule, templates, template } = await savedTemplate();

    editColor(storeModule, "#ff0000");
    expect(templates.updateTemplate(template.id, "pane-0")).toBe(true);
    expect(storedColor()).toBe("#ff0000");
    expect(templates.hasPreviousVersion(template.id)).toBe(true);

    expect(templates.restorePreviousVersion(template.id)).toBe(true);
    expect(storedColor()).toBe("#111111");
    expect(templates.hasPreviousVersion(template.id)).toBe(false);
  });

  it("writes nothing while auto-update is off, and one write for a burst when on", async () => {
    jest.useFakeTimers();
    const { storeModule, templates, template } = await savedTemplate();
    const stop = templates.startTemplateAutoUpdate();

    writes.length = 0;
    editColor(storeModule, "#222222");
    jest.advanceTimersByTime(templates.AUTO_UPDATE_DELAY_MS + 50);
    expect(templateWrites()).toBe(0);
    expect(storedColor()).toBe("#111111");

    expect(templates.setTemplateAutoUpdate(template.id, true)).toBe(true);
    writes.length = 0;
    editColor(storeModule, "#333333");
    editColor(storeModule, "#444444");
    editColor(storeModule, "#555555");
    jest.advanceTimersByTime(templates.AUTO_UPDATE_DELAY_MS + 50);

    expect(templateWrites()).toBe(1);
    expect(storedColor()).toBe("#555555");
    stop();
  });

  it("never auto-writes after an apply", async () => {
    jest.useFakeTimers();
    const { storeModule, templates, template } = await savedTemplate();
    const stop = templates.startTemplateAutoUpdate();
    expect(templates.setTemplateAutoUpdate(template.id, true)).toBe(true);

    editColor(storeModule, "#222222");
    expect(templates.applyTemplate(template.id, "pane-0")).toBe(true);
    writes.length = 0;
    jest.advanceTimersByTime(templates.AUTO_UPDATE_DELAY_MS + 50);

    expect(templateWrites()).toBe(0);
    stop();
  });

  it("refuses to overwrite a Needs-attention template without confirmation", async () => {
    storage.set(
      STORAGE_KEY,
      JSON.stringify({
        templateVersion: 1,
        templates: [
          {
            id: "n",
            name: "n",
            templateVersion: 1,
            config: { version: 1 },
            indicators: {
              studies: [
                { type: "ema", settings: { period: 9 } },
                { type: "supertrend", settings: { length: 10 } },
              ],
              natives: [],
            },
            createdAt: 1,
          },
        ],
      }),
    );
    const { registry, templates } = await modules();
    registry.registerChart("pane-0", fakeChart().handle);
    expect(templates.getTemplates()[0].unsupportedIndicators).toEqual(["supertrend"]);

    expect(templates.updateTemplate("n", "pane-0")).toBe(false);
    expect(templates.updateTemplate("n", "pane-0", { confirmNeedsAttention: () => true })).toBe(true);
  });

  it("never writes to a read-only store", async () => {
    const newer = JSON.stringify({
      templateVersion: 9,
      templates: [
        { id: "future", name: "future", templateVersion: 9, config: { version: 1 }, createdAt: 2 },
      ],
    });
    storage.set(STORAGE_KEY, newer);
    const { registry, templates } = await modules();
    registry.registerChart("pane-0", fakeChart().handle);
    writes.length = 0;

    expect(templates.setTemplateAutoUpdate("future", true)).toBe(false);
    expect(templates.updateTemplate("future", "pane-0")).toBe(false);
    expect(templateWrites()).toBe(0);
    expect(storage.get(STORAGE_KEY)).toBe(newer);
  });

  it("keeps a pane's draft while the named template stays unchanged, across reload", async () => {
    const { storeModule, templates, template } = await savedTemplate();

    editColor(storeModule, "#ff0000");
    expect(storedColor()).toBe("#111111");
    expect(templates.isTemplateModified("pane-0")).toBe(true);

    // A reload reads the stored document again: still the saved colour.
    jest.resetModules();
    const reloaded = await import("@/lib/vela-templates");
    const after = reloaded.getTemplates().find((entry) => entry.id === template.id);
    expect(
      (after?.indicators?.studies[0].settings as { color?: string } | undefined)?.color,
    ).toBe("#111111");
  });

  it("warns visibly when browser storage rejects a write", async () => {
    const { templates } = await modules();
    const chart = fakeChart();
    (await import("@/lib/chart-registry")).registerChart("pane-0", chart.handle);
    const localStorageStub = window.localStorage as unknown as { setItem: jest.Mock };
    localStorageStub.setItem.mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    expect(templates.saveTemplate("blocked")).toBe(false);
    const alert = window.alert as unknown as jest.Mock;
    expect(alert).toHaveBeenCalledTimes(1);
    expect(String(alert.mock.calls[0][0])).toMatch(/could not save/i);
  });
});
