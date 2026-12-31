import { describe, it, expect, jest } from "@jest/globals";
import {
  COMMANDS,
  COMMAND_CATEGORIES,
  commandById,
  matchCommand,
  type CommandContext,
  type CommandId,
} from "@/lib/commands";
import {
  defaultCommandShortcuts,
  findShortcutConflict,
  VELA_RESERVED_SHORTCUTS,
} from "@/lib/shortcut-bindings";
import {
  eventMatchesShortcut,
  formatShortcut,
  isEditableEventTarget,
} from "@/lib/shortcuts";
import type { Store } from "@/lib/store";

/**
 * Registry coverage: the command list is the single source for the shell matcher
 * and the settings panel, and every action keeps its safety behavior (messages
 * instead of silent no-ops, the same order confirmation as the top-bar buttons).
 */

type Loose = Record<string, unknown>;

function makeState(overrides: Loose = {}) {
  return {
    panes: [{ id: "p1", symbol: "BTCUSDT", timeframe: "1h", studies: [], drawings: [] }],
    activePaneId: "p1",
    contextMenu: null,
    clipboardPrice: null,
    magnet: false,
    chartSettings: {
      oneClickTrading: false,
      logScale: false,
      priceScaleMode: "normal",
      invertScale: false,
    },
    rightOpen: true,
    rightPanelOpen: true,
    rightDock: "strategy",
    bottomOpen: false,
    orientation: "h",
    selectedDrawingId: null,
    addAlert: jest.fn(),
    setRightDock: jest.fn(),
    setRightPanelOpen: jest.fn(),
    setBottomOpen: jest.fn(),
    setBottomTab: jest.fn(),
    setMaximizedPane: jest.fn(),
    setLayout: jest.fn(),
    toggleOrientation: jest.fn(),
    setSettingsOpen: jest.fn(),
    setTimeframe: jest.fn(),
    patchChartSettings: jest.fn(),
    addDrawing: jest.fn(),
    removeDrawing: jest.fn(),
    setMagnet: jest.fn(),
    setRange: jest.fn(),
    setDrawingTool: jest.fn(),
    ...overrides,
  };
}

function setup(options: { state?: Loose; ctx?: Loose } = {}) {
  const state = makeState(options.state);
  const mocks = {
    switchWorkspace: jest.fn(),
    navigate: jest.fn(),
    notify: jest.fn(),
    confirm: jest.fn(() => true),
    submitOrder: jest.fn(),
    cancelOrder: jest.fn(),
    closePosition: jest.fn(),
    flattenAll: jest.fn(async () => undefined),
  };
  const ctx = {
    get: () => state as unknown as Store,
    chart: () => undefined,
    workspace: () => null,
    crosshair: () => null,
    workspaces: () => ({ activeId: "w1", ids: ["w1", "w2", "w3"] }),
    newClientOrderId: () => "client-1",
    orderQty: () => 1,
    marginLabel: () => "10 USDT",
    tradingFor: () => ({ confirmOrders: false }),
    lastPrice: () => 100,
    orders: () => [],
    positions: () => [],
    ...mocks,
    ...options.ctx,
  } as unknown as CommandContext;
  return { state, ctx, mocks };
}

function run(id: CommandId, ctx: CommandContext) {
  const command = COMMANDS.find((candidate) => candidate.id === id);
  if (!command) throw new Error(`missing command ${id}`);
  command.run(ctx);
}

/** Full chart-settings shape for command cases that override one flag. */
function settings(patch: Loose = {}) {
  return {
    oneClickTrading: false,
    logScale: false,
    priceScaleMode: "normal",
    invertScale: false,
    ...patch,
  };
}

describe("command registry", () => {
  it("lists each command once with a label, a known category and a default chord", () => {
    const ids = COMMANDS.map((command) => command.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const command of COMMANDS) {
      expect(command.label.length).toBeGreaterThan(0);
      expect(COMMAND_CATEGORIES).toContain(command.category);
      expect(
        command.defaultShortcut === null || command.defaultShortcut.key.length > 0,
      ).toBe(true);
    }
    expect(formatShortcut({ key: "k", ctrl: true })).toBe("Ctrl + K");
    expect(formatShortcut({ key: "arrowleft", alt: true })).toBe("Alt + Left");
  });

  it("feeds the settings defaults from the registry, not a second list", () => {
    const defaults = defaultCommandShortcuts();
    expect(Object.keys(defaults).sort()).toEqual(COMMANDS.map((c) => c.id).sort());
    for (const command of COMMANDS) {
      expect(defaults[command.id]).toEqual(command.defaultShortcut);
    }
  });

  it("ships no default that collides with another command or the chart engine", () => {
    const defaults = defaultCommandShortcuts();
    for (const command of COMMANDS) {
      if (!command.defaultShortcut) continue;
      expect(findShortcutConflict(defaults, command.defaultShortcut, command.id)).toBeNull();
    }
    for (const reserved of VELA_RESERVED_SHORTCUTS) {
      expect(
        COMMANDS.some(
          (command) =>
            command.defaultShortcut !== null &&
            command.defaultShortcut.key === reserved.chord.key &&
            Boolean(command.defaultShortcut.ctrl) === Boolean(reserved.chord.ctrl) &&
            Boolean(command.defaultShortcut.alt) === Boolean(reserved.chord.alt) &&
            Boolean(command.defaultShortcut.shift) === Boolean(reserved.chord.shift),
        ),
      ).toBe(false);
    }
  });

  it("routes symbol search, the journal and the indicator picker", () => {
    const openSymbolSearch = jest.fn();
    const openIndicators = jest.fn(() => true);
    const { ctx, mocks } = setup({
      ctx: { workspace: () => ({ openSymbolSearch, openIndicators }) },
    });
    run("nav.symbolSearch", ctx);
    expect(openSymbolSearch).toHaveBeenCalledTimes(1);
    run("chart.indicators", ctx);
    expect(openIndicators).toHaveBeenCalledTimes(1);
    run("nav.journal", ctx);
    expect(mocks.navigate).toHaveBeenCalledWith("/journal");
  });

  it("fits the chart through Vela and resets the stored range", () => {
    const setVisibleRangePreset = jest.fn();
    const set = jest.fn();
    const { ctx, state } = setup({
      ctx: {
        chart: () => ({
          vela: { setVisibleRangePreset, renderer: { set }, getVisibleRange: () => ({ from: 1_000 }) },
        }),
      },
    });
    run("chart.fit", ctx);
    expect(setVisibleRangePreset).toHaveBeenCalledWith("ALL");
    expect(set).toHaveBeenCalledWith("autoScale", true);
    expect(state.setRange).toHaveBeenCalledWith("All");
  });

  it("opens the native chart settings dialog", () => {
    const openSettings = jest.fn();
    const { ctx } = setup({
      ctx: { chart: () => ({ renderer: { openSettings } }) },
    });
    run("chart.settings", ctx);
    expect(openSettings).toHaveBeenCalledTimes(1);
  });

  it("sets the cursor tool and toggles the magnet", () => {
    const { ctx, state } = setup();
    run("draw.cursor", ctx);
    expect(state.setDrawingTool).toHaveBeenCalledWith("cursor");
    run("draw.magnet", ctx);
    expect(state.setMagnet).toHaveBeenCalledWith(true);
  });

  it("draws a horizontal ray at the crosshair, or explains why it cannot", () => {
    const withCross = setup({
      ctx: {
        crosshair: () => ({ paneId: "p1", price: 42, time: 1_700_000_000 }),
        chart: () => ({ vela: { getVisibleRange: () => ({ from: 1_600_000_000_000 }) } }),
      },
    });
    run("draw.horizontalRay", withCross.ctx);
    expect(withCross.state.addDrawing).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({ tool: "hray", points: [{ time: 1_600_000_000, price: 42 }] }),
    );

    const withoutCross = setup();
    run("draw.horizontalRay", withoutCross.ctx);
    expect(withoutCross.state.addDrawing).not.toHaveBeenCalled();
    expect(withoutCross.mocks.notify).toHaveBeenCalledWith(
      "info",
      expect.stringContaining("No crosshair price"),
    );
  });

  it("pastes a copied price, or says there is none", () => {
    const withClipboard = setup({ state: { clipboardPrice: 77 } });
    run("draw.pastePriceRay", withClipboard.ctx);
    expect(withClipboard.state.addDrawing).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({ tool: "hray", points: [expect.objectContaining({ price: 77 })] }),
    );

    const emptyClipboard = setup();
    run("draw.pastePriceRay", emptyClipboard.ctx);
    expect(emptyClipboard.state.addDrawing).not.toHaveBeenCalled();
    expect(emptyClipboard.mocks.notify).toHaveBeenCalledWith(
      "info",
      expect.stringContaining("No copied price"),
    );
  });

  it("adds an alert at the crosshair, or says there is none", () => {
    const withCross = setup({
      ctx: { crosshair: () => ({ paneId: "p1", price: 50, time: null }) },
    });
    run("alerts.add", withCross.ctx);
    expect(withCross.state.addAlert).toHaveBeenCalledWith({
      symbol: "BTCUSDT",
      price: 50,
      side: "above",
      enabled: true,
    });
    expect(withCross.state.setRightDock).toHaveBeenCalledWith("alerts");

    const withoutCross = setup();
    run("alerts.add", withoutCross.ctx);
    expect(withoutCross.state.addAlert).not.toHaveBeenCalled();
    expect(withoutCross.mocks.notify).toHaveBeenCalled();
  });

  it("submits hotkey orders without confirmation when confirmOrders is off", () => {
    const { ctx, mocks } = setup({
      state: { clipboardPrice: 100 },
      ctx: { tradingFor: () => ({ confirmOrders: false }) },
    });
    run("trade.buyLimit", ctx);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.submitOrder).toHaveBeenCalledWith({
      symbol: "BTCUSDT",
      side: "buy",
      type: "limit",
      price: 100,
      qty: 1,
      clientOrderId: "client-1",
    });
  });

  it("asks for the same confirmation the top-bar button would, and aborts on cancel", () => {
    const ask = setup({
      state: { clipboardPrice: 100 },
      ctx: { tradingFor: () => ({ confirmOrders: true }) },
    });
    run("trade.sellStop", ask.ctx);
    expect(ask.mocks.confirm).toHaveBeenCalledTimes(1);
    expect(ask.mocks.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({ side: "sell", type: "stop", price: 100 }),
    );

    const declinedConfirm = jest.fn(() => false);
    const declined = setup({
      state: { clipboardPrice: 100 },
      ctx: { tradingFor: () => ({ confirmOrders: true }), confirm: declinedConfirm },
    });
    run("trade.sellStop", declined.ctx);
    expect(declinedConfirm).toHaveBeenCalledTimes(1);
    expect(declined.mocks.submitOrder).not.toHaveBeenCalled();
  });

  it("skips confirmation under one-click trading, exactly like the buttons", () => {
    const { ctx, mocks } = setup({
      state: { clipboardPrice: 100, chartSettings: { oneClickTrading: true } },
      ctx: { tradingFor: () => ({ confirmOrders: true }) },
    });
    run("trade.buyLimit", ctx);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.submitOrder).toHaveBeenCalledTimes(1);
  });

  it("never submits a hotkey order without a price or a size", () => {
    const noPrice = setup({ ctx: { tradingFor: () => ({ confirmOrders: true }) } });
    run("trade.buyLimit", noPrice.ctx);
    expect(noPrice.mocks.submitOrder).not.toHaveBeenCalled();
    expect(noPrice.mocks.notify).toHaveBeenCalled();

    const noQty = setup({ state: { clipboardPrice: 100 }, ctx: { orderQty: () => 0 } });
    run("trade.buyLimit", noQty.ctx);
    expect(noQty.mocks.submitOrder).not.toHaveBeenCalled();
    expect(noQty.mocks.notify).toHaveBeenCalled();
  });

  it("switches workspaces by slot and relative step (wrapping)", () => {
    const slot = setup();
    run("workspace.2", slot.ctx);
    expect(slot.mocks.switchWorkspace).toHaveBeenCalledWith("w2");

    const next = setup();
    run("workspace.next", next.ctx);
    expect(next.mocks.switchWorkspace).toHaveBeenCalledWith("w2");

    const prevFromFirst = setup();
    run("workspace.prev", prevFromFirst.ctx);
    expect(prevFromFirst.mocks.switchWorkspace).toHaveBeenCalledWith("w3");
  });

  it("matches Ctrl+Cmd and only the declared modifiers", () => {
    const { ctx, mocks } = setup({
      ctx: { workspace: () => ({ openSymbolSearch: jest.fn(), openIndicators: () => true }) },
    });
    const defaults = defaultCommandShortcuts();
    const matches = (
      key: string,
      mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean },
    ) => {
      const event = {
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        ...mods,
      } as unknown as KeyboardEvent;
      const command = COMMANDS.find((candidate) =>
        eventMatchesShortcut(event, defaults[candidate.id]),
      );
      return command?.id ?? null;
    };
    expect(matches("k", { ctrlKey: true })).toBe("nav.symbolSearch");
    expect(matches("k", { metaKey: true })).toBe("nav.symbolSearch");
    expect(matches("k", { altKey: true })).toBeNull();
    expect(matches("t", { shiftKey: true })).toBe("trade.buyLimit");
    expect(matches("t", {})).toBeNull();
    run("nav.symbolSearch", ctx);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});

describe("stage 2 commands", () => {
  it("switches the active pane's timeframe", () => {
    const { ctx, state } = setup();
    run("timeframe.15m", ctx);
    expect(state.setTimeframe).toHaveBeenCalledWith("15m");
  });

  it("toggles log and inverted scales through chart settings", () => {
    const on = setup({ state: { chartSettings: settings() } });
    run("chart.toggleLog", on.ctx);
    expect(on.state.patchChartSettings).toHaveBeenCalledWith({ logScale: true });

    const off = setup({ state: { chartSettings: settings({ logScale: true }) } });
    run("chart.toggleLog", off.ctx);
    expect(off.state.patchChartSettings).toHaveBeenCalledWith({
      logScale: false,
      priceScaleMode: "normal",
    });

    const invert = setup({ state: { chartSettings: settings() } });
    run("chart.toggleInvert", invert.ctx);
    expect(invert.state.patchChartSettings).toHaveBeenCalledWith({ invertScale: true });
  });

  it("zooms through the workspace glider and says when there is no chart", () => {
    const zoom = jest.fn();
    const { ctx } = setup({ ctx: { workspace: () => ({ zoom }) } });
    run("chart.zoomIn", ctx);
    expect(zoom).toHaveBeenCalledWith("in");
    run("chart.zoomOut", ctx);
    expect(zoom).toHaveBeenLastCalledWith("out");

    const noChart = setup();
    run("chart.zoomIn", noChart.ctx);
    expect(noChart.mocks.notify).toHaveBeenCalledWith(
      "info",
      expect.stringContaining("mounted chart"),
    );
  });

  it("arms drawing tools and deletes the selected drawing", () => {
    const trend = setup();
    run("draw.trend", trend.ctx);
    expect(trend.state.setDrawingTool).toHaveBeenCalledWith("trend");

    const none = setup();
    run("draw.delete", none.ctx);
    expect(none.state.removeDrawing).not.toHaveBeenCalled();
    expect(none.mocks.notify).toHaveBeenCalledWith(
      "info",
      expect.stringContaining("No drawing selected"),
    );

    const selected = setup({ state: { selectedDrawingId: "d1" } });
    run("draw.delete", selected.ctx);
    expect(selected.state.removeDrawing).toHaveBeenCalledWith("p1", "d1");
  });

  it("toggles panels, opens dock views and resets the layout", () => {
    const { ctx, state } = setup();
    run("panels.toggleRight", ctx);
    expect(state.setRightPanelOpen).toHaveBeenCalledWith(false);
    run("panels.toggleBottom", ctx);
    expect(state.setBottomOpen).toHaveBeenCalledWith(true);
    run("panels.positions", ctx);
    expect(state.setBottomTab).toHaveBeenCalledWith("positions");
    run("panels.orders", ctx);
    expect(state.setBottomTab).toHaveBeenCalledWith("orders");
    run("panels.tape", ctx);
    expect(state.setRightDock).toHaveBeenCalledWith("tape");
    run("panels.depth", ctx);
    expect(state.setRightDock).toHaveBeenCalledWith("depth");
    run("alerts.panel", ctx);
    expect(state.setRightDock).toHaveBeenCalledWith("alerts");
    run("layout.reset", ctx);
    expect(state.setMaximizedPane).toHaveBeenCalledWith(null);
    expect(state.setLayout).toHaveBeenCalledWith(1);
    run("settings.shortcuts", ctx);
    expect(state.setSettingsOpen).toHaveBeenCalledWith(true);
  });

  it("re-opens a folded right panel instead of only its body", () => {
    const folded = setup({ state: { rightOpen: false, rightPanelOpen: false } });
    run("panels.toggleRight", folded.ctx);
    expect(folded.state.setRightDock).toHaveBeenCalledWith("strategy");
  });

  it("places market orders through the button rule and dispatch path", () => {
    const ask = setup({
      ctx: { tradingFor: () => ({ confirmOrders: true, defaultOrderType: "market" }) },
    });
    run("trade.buyMarket", ask.ctx);
    expect(ask.mocks.confirm).toHaveBeenCalledTimes(1);
    expect(ask.mocks.submitOrder).toHaveBeenCalledWith({
      symbol: "BTCUSDT",
      side: "buy",
      type: "market",
      price: 100,
      qty: 1,
      clientOrderId: "client-1",
    });

    const declined = setup({
      ctx: {
        tradingFor: () => ({ confirmOrders: true, defaultOrderType: "market" }),
        confirm: jest.fn(() => false),
      },
    });
    run("trade.sellMarket", declined.ctx);
    expect(declined.mocks.submitOrder).not.toHaveBeenCalled();

    const oneClick = setup({
      state: { chartSettings: settings({ oneClickTrading: true }) },
      ctx: { tradingFor: () => ({ confirmOrders: true, defaultOrderType: "market" }) },
    });
    run("trade.sellMarket", oneClick.ctx);
    expect(oneClick.mocks.confirm).not.toHaveBeenCalled();
    expect(oneClick.mocks.submitOrder).toHaveBeenCalledTimes(1);
  });

  it("explains why a market order cannot be sized", () => {
    const noPrice = setup({ ctx: { lastPrice: () => null } });
    run("trade.buyMarket", noPrice.ctx);
    expect(noPrice.mocks.submitOrder).not.toHaveBeenCalled();
    expect(noPrice.mocks.notify).toHaveBeenCalledWith("info", expect.stringContaining("No price"));

    const noQty = setup({ ctx: { orderQty: () => 0 } });
    run("trade.buyMarket", noQty.ctx);
    expect(noQty.mocks.submitOrder).not.toHaveBeenCalled();
    expect(noQty.mocks.notify).toHaveBeenCalledWith("info", expect.stringContaining("No order size"));
  });

  it("cancels the active symbol's orders under the same confirmation rule", () => {
    const orders = [
      { id: "o1", symbol: "BTCUSDT" },
      { id: "o2", symbol: "BTCUSDT" },
      { id: "o3", symbol: "ETHUSDT" },
    ];
    const { ctx, mocks } = setup({
      ctx: { orders: () => orders, tradingFor: () => ({ confirmOrders: true }) },
    });
    run("trade.cancelOrders", ctx);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.cancelOrder).toHaveBeenNthCalledWith(1, "o1");
    expect(mocks.cancelOrder).toHaveBeenNthCalledWith(2, "o2");
    expect(mocks.cancelOrder).toHaveBeenCalledTimes(2);

    const none = setup();
    run("trade.cancelOrders", none.ctx);
    expect(none.mocks.cancelOrder).not.toHaveBeenCalled();
    expect(none.mocks.notify).toHaveBeenCalledWith(
      "info",
      expect.stringContaining("No open orders"),
    );
  });

  it("always asks before close-position and flatten, even with one-click trading on", () => {
    const positions = [
      { id: "p1", symbol: "BTCUSDT", side: "long" as const, qty: 0.5 },
      { id: "p2", symbol: "ETHUSDT", side: "short" as const, qty: 2 },
    ];
    const oneClick = settings({ oneClickTrading: true });

    const close = setup({
      state: { chartSettings: oneClick },
      ctx: { positions: () => positions, tradingFor: () => ({ confirmOrders: false }) },
    });
    run("trade.closePosition", close.ctx);
    expect(close.mocks.confirm).toHaveBeenCalledTimes(1);
    expect(close.mocks.closePosition).toHaveBeenCalledWith("BTCUSDT");

    const declined = setup({
      state: { chartSettings: oneClick },
      ctx: { positions: () => positions, confirm: jest.fn(() => false) },
    });
    run("trade.flatten", declined.ctx);
    expect(declined.mocks.closePosition).not.toHaveBeenCalled();

    const flatten = setup({
      state: { chartSettings: oneClick },
      ctx: { positions: () => positions, tradingFor: () => ({ confirmOrders: false }) },
    });
    run("trade.flatten", flatten.ctx);
    expect(flatten.mocks.confirm).toHaveBeenCalledTimes(1);
    expect(flatten.mocks.flattenAll).toHaveBeenCalledTimes(1);
    expect(flatten.mocks.closePosition).not.toHaveBeenCalled();

    const none = setup();
    run("trade.closePosition", none.ctx);
    expect(none.mocks.closePosition).not.toHaveBeenCalled();
    expect(none.mocks.notify).toHaveBeenCalledWith(
      "info",
      expect.stringContaining("No open BTCUSDT position"),
    );
    run("trade.flatten", none.ctx);
    expect(none.mocks.notify).toHaveBeenCalledWith(
      "info",
      expect.stringContaining("No open positions"),
    );
  });

  it("ships the new trading and palette-only commands unbound", () => {
    const unbound: CommandId[] = [
      "trade.buyMarket",
      "trade.sellMarket",
      "trade.cancelOrders",
      "trade.closePosition",
      "timeframe.1m",
      "chart.toggleLog",
      "draw.delete",
      "panels.positions",
    ];
    for (const id of unbound) {
      expect(commandById(id).defaultShortcut).toBeNull();
    }
    // Panic flatten has a default shortcut (Ctrl+Alt+Shift+F).
    expect(commandById("trade.flatten").defaultShortcut).toEqual({ key: "f", ctrl: true, alt: true, shift: true });
  });
});

describe("editable-field guard", () => {
  const eventWith = (target: unknown) => ({ target }) as Pick<KeyboardEvent, "target">;

  it("blocks every spelling of a text field", () => {
    expect(isEditableEventTarget(eventWith({ tagName: "INPUT" }))).toBe(true);
    expect(isEditableEventTarget(eventWith({ tagName: "TEXTAREA" }))).toBe(true);
    expect(isEditableEventTarget(eventWith({ tagName: "SELECT" }))).toBe(true);
    expect(isEditableEventTarget(eventWith({ tagName: "DIV", isContentEditable: true }))).toBe(
      true,
    );
    // Monaco-style editor: no textarea, only role=textbox on the target or an ancestor.
    expect(
      isEditableEventTarget(
        eventWith({ tagName: "DIV", closest: () => ({ tagName: "DIV" }) }),
      ),
    ).toBe(true);
  });

  it("never resolves a command while the keystroke is being typed", () => {
    const shortcuts = defaultCommandShortcuts();
    const key = (target: unknown, k: string, mods: Record<string, boolean> = {}) =>
      ({
        target,
        key: k,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        ...mods,
      }) as unknown as KeyboardEvent;

    expect(matchCommand(key({ tagName: "CANVAS" }, "t", { shiftKey: true }), shortcuts)?.id).toBe(
      "trade.buyLimit",
    );
    expect(matchCommand(key({ tagName: "INPUT" }, "t", { shiftKey: true }), shortcuts)).toBeNull();
    expect(matchCommand(key({ tagName: "SELECT" }, "l", { altKey: true }), shortcuts)).toBeNull();
    expect(
      matchCommand(key({ tagName: "DIV", closest: () => ({}) }, "m", { altKey: true }), shortcuts),
    ).toBeNull();
    // Esc in a field is text-editing, not the cursor tool.
    expect(matchCommand(key({ tagName: "TEXTAREA" }, "Escape"), shortcuts)).toBeNull();
  });

  it("lets chart keystrokes through outside a field", () => {
    expect(isEditableEventTarget(eventWith({ tagName: "CANVAS", closest: () => null }))).toBe(
      false,
    );
    expect(isEditableEventTarget(eventWith(null))).toBe(false);
  });
});
