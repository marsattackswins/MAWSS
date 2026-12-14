import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { MAWS_WORKSPACE_KEY } from "@/lib/maws/brand";

/**
 * Global shortcut bindings: they live under their own versioned key, persist
 * only overrides, migrate from the old workspace document once, and detect
 * conflicts against both the registry and the chart engine.
 */

const SHORTCUTS_KEY = "maws.shortcuts.v1";
const WORKSPACES_KEY = "maws.workspaces.v1";

type BindingsModule = typeof import("@/lib/shortcut-bindings");

function installStorage(seed: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(seed));
  const localStorage = {
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
  (globalThis as unknown as { window: { localStorage: typeof localStorage } }).window = {
    localStorage,
  };
  return { map, localStorage };
}

function freshBindings(): BindingsModule {
  let mod: BindingsModule | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- a fresh module registry per case.
    mod = require("@/lib/shortcut-bindings") as BindingsModule;
  });
  if (!mod) throw new Error("isolateModules did not load @/lib/shortcut-bindings");
  return mod;
}

function storedBindings(map: Map<string, string>): Record<string, unknown> {
  const raw = map.get(SHORTCUTS_KEY);
  expect(raw).toBeDefined();
  return (JSON.parse(raw as string) as { bindings: Record<string, unknown> }).bindings;
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe("global shortcut bindings", () => {
  it("starts from the registry defaults", () => {
    installStorage();
    const bindings = freshBindings().getCommandShortcuts();
    expect(bindings["draw.magnet"]).toEqual({ key: "m", alt: true });
    expect(bindings["nav.symbolSearch"]).toEqual({ key: "k", ctrl: true });
    expect(bindings["settings.shortcuts"]).toEqual({ key: "k", ctrl: true, alt: true });
    expect(bindings["trade.buyLimit"]).toEqual({ key: "t", shift: true });
  });

  it("survives a reload and stores only the override", () => {
    const { map } = installStorage();
    const first = freshBindings();
    first.setCommandShortcut("draw.magnet", { key: "j", ctrl: true });

    expect(storedBindings(map)).toMatchObject({ "draw.magnet": { key: "j", ctrl: true } });
    expect(Object.keys(storedBindings(map))).toEqual(["draw.magnet"]);
    expect(JSON.parse(map.get(SHORTCUTS_KEY) as string).version).toBe(1);

    const reloaded = freshBindings();
    expect(reloaded.getCommandShortcuts()["draw.magnet"]).toMatchObject({ key: "j", ctrl: true });
    expect(reloaded.getCommandShortcuts()["trade.buyLimit"]).toMatchObject({
      key: "t",
      shift: true,
    });
  });

  it("ignores a document it does not understand", () => {
    installStorage({
      [SHORTCUTS_KEY]: JSON.stringify({ version: 99, bindings: { "draw.magnet": null } }),
    });
    const bindings = freshBindings().getCommandShortcuts();
    expect(bindings["draw.magnet"]).toEqual({ key: "m", alt: true });
  });

  it("resets one command, one category, or everything", () => {
    installStorage();
    const bindings = freshBindings();
    bindings.setCommandShortcut("draw.magnet", { key: "j", ctrl: true });
    bindings.setCommandShortcut("draw.cursor", { key: "c" });
    bindings.setCommandShortcut("chart.fit", { key: "f" });

    bindings.resetCommandShortcut("draw.magnet");
    expect(bindings.getCommandShortcuts()["draw.magnet"]).toEqual({ key: "m", alt: true });
    expect(bindings.getCommandShortcuts()["draw.cursor"]).toEqual({ key: "c" });

    bindings.resetCategoryShortcuts("Drawings");
    expect(bindings.getCommandShortcuts()["draw.cursor"]).toEqual({ key: "escape" });
    expect(bindings.getCommandShortcuts()["chart.fit"]).toEqual({ key: "f" });

    bindings.resetAllShortcuts();
    expect(bindings.getCommandShortcuts()["chart.fit"]).toEqual({ key: "r", alt: true });
  });

  it("migrates custom bindings from the old workspace document exactly once", () => {
    const legacy = {
      state: {
        shortcuts: {
          toggleMagnet: { key: "j", ctrl: true },
          fitChart: { key: "r", alt: true }, // unchanged: leave it on the new default
          buyLimit: { key: "u", shift: true },
          buyLimitAtCross: { key: "b", alt: true, shift: true },
        },
      },
      version: 0,
    };
    const { map } = installStorage({ [MAWS_WORKSPACE_KEY]: JSON.stringify(legacy) });
    const bindings = freshBindings();

    expect(bindings.getCommandShortcuts()["draw.magnet"]).toMatchObject({ key: "j", ctrl: true });
    expect(bindings.getCommandShortcuts()["trade.buyLimit"]).toMatchObject({
      key: "u",
      shift: true,
    });
    expect(storedBindings(map)).toMatchObject({
      "draw.magnet": { key: "j", ctrl: true },
      "trade.buyLimit": { key: "u", shift: true },
    });
    // The old document is left untouched; the new key is authoritative afterwards.
    expect(map.get(MAWS_WORKSPACE_KEY)).toBe(JSON.stringify(legacy));
    expect(bindings.getCommandShortcuts()["chart.fit"]).toEqual({ key: "r", alt: true });
  });

  it("falls back to the active workspace snapshot when the workspace document has none", () => {
    installStorage({
      [WORKSPACES_KEY]: JSON.stringify({
        version: 1,
        activeId: "w2",
        items: [
          { id: "w1", name: "Main", snapshot: { shortcuts: { toggleMagnet: null } } },
          {
            id: "w2",
            name: "Second",
            snapshot: { shortcuts: { pastePriceRay: { key: "p", ctrl: true } } },
          },
        ],
      }),
    });
    const bindings = freshBindings();
    expect(bindings.getCommandShortcuts()["draw.pastePriceRay"]).toMatchObject({
      key: "p",
      ctrl: true,
    });
    expect(bindings.getCommandShortcuts()["draw.magnet"]).toEqual({ key: "m", alt: true });
  });

  it("flags registry clashes and chart-engine chords before saving", () => {
    const { findShortcutConflict } = freshBindings();
    const { getCommandShortcuts } = freshBindings();
    const map = getCommandShortcuts();

    expect(findShortcutConflict(map, { key: "m", alt: true })).toMatchObject({
      kind: "command",
      id: "draw.magnet",
    });
    expect(findShortcutConflict(map, { key: "m", alt: true }, "draw.magnet")).toBeNull();
    expect(findShortcutConflict(map, { key: "l", alt: true })).toMatchObject({
      kind: "vela",
    });
    // The registry owns Alt+R, Alt+H and "/", so they are ordinary commands now.
    expect(findShortcutConflict(map, { key: "r", alt: true })).toMatchObject({
      kind: "command",
      id: "chart.fit",
    });
    expect(findShortcutConflict(map, { key: "/" })).toMatchObject({
      kind: "command",
      id: "chart.indicators",
    });
    expect(findShortcutConflict(map, { key: "h", alt: true })).toMatchObject({
      kind: "command",
      id: "draw.horizontalRay",
    });
  });
});
