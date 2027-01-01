/**
 * On-chart trade management (TradeManager + trade-marks guards).
 *
 * Covers the parts that can be asserted without a browser:
 *   - TP/SL drag validation (a bracket may never cross its entry),
 *   - close-fraction clamping,
 *   - partial close being refused for live accounts,
 *   - reverse dispatch never falls back to close-then-open; connected requests
 *     use only the dedicated reverse endpoint.
 *
 * The DOM overlay is exercised in the browser check; the actions below are
 * the exact dispatch functions invoked by enabled controls.
 */

import { describe, test, expect, beforeEach, afterEach, jest } from "@jest/globals";
import {
  CLOSE_FRACTIONS,
  clampCloseFraction,
  isProtectiveLegOrder,
  validExitPrice,
} from "@/lib/trade-marks";
import {
  dispatchClosePositionFraction,
  dispatchReversePosition,
} from "@/lib/trading/dispatch";
import { useAppStore } from "@/lib/store";
import { useLiveStore } from "@/lib/live/store";
import { liveApi } from "@/lib/live/api";
import { DEFAULT_CHART_SETTINGS } from "@/types";

jest.mock("@/lib/trading/sounds", () => ({ playExecutionSound: jest.fn() }));
jest.mock("@/lib/maws/feed", () => ({
  mawsFeed: {
    getQuote: () => ({ symbol: "BTCUSDT", last: 100, bid: 100, ask: 100, time: 0 }),
    getKlineStatus: () => "live",
  },
}));

beforeEach(() => {
  useAppStore.setState({
    connectedBroker: null,
  });
  useLiveStore.setState({ attached: false, profileId: null });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("validExitPrice", () => {
  test("a long's take profit is above the entry and its stop below", () => {
    expect(validExitPrice("long", 100, "tp", 101)).toBe(true);
    expect(validExitPrice("long", 100, "tp", 99)).toBe(false);
    expect(validExitPrice("long", 100, "sl", 99)).toBe(true);
    expect(validExitPrice("long", 100, "sl", 101)).toBe(false);
  });

  test("a short mirrors the rule", () => {
    expect(validExitPrice("short", 100, "tp", 99)).toBe(true);
    expect(validExitPrice("short", 100, "tp", 101)).toBe(false);
    expect(validExitPrice("short", 100, "sl", 101)).toBe(true);
    expect(validExitPrice("short", 100, "sl", 99)).toBe(false);
  });

  test("an exit exactly on the entry, or a non-price, is refused", () => {
    expect(validExitPrice("long", 100, "tp", 100)).toBe(false);
    expect(validExitPrice("short", 100, "sl", 100)).toBe(false);
    expect(validExitPrice("long", 100, "tp", Number.NaN)).toBe(false);
    expect(validExitPrice("long", 100, "sl", 0)).toBe(false);
  });
});

describe("isProtectiveLegOrder (exact cause of the failed SL drag)", () => {
  const pos = { symbol: "BTCUSDT", tp: 50000, sl: 40000 };
  test("the exchange bracket rows at TP/SL are skipped so they cannot steal the drag", () => {
    expect(isProtectiveLegOrder({ symbol: "BTCUSDT", price: 40000, closePosition: true }, [pos])).toBe(true);
    expect(isProtectiveLegOrder({ symbol: "BTCUSDT", price: 50000, closePosition: true }, [pos])).toBe(true);
  });

  test("a user order or another symbol's bracket is still drawn as an order line", () => {
    expect(isProtectiveLegOrder({ symbol: "BTCUSDT", price: 40000, closePosition: false }, [pos])).toBe(false);
    expect(isProtectiveLegOrder({ symbol: "ETHUSDT", price: 40000, closePosition: true }, [pos])).toBe(false);
    expect(isProtectiveLegOrder({ symbol: "BTCUSDT", price: 41000, closePosition: true }, [pos])).toBe(false);
  });
});

describe("trade pill side setting", () => {
  test("defaults to the left and is persisted by a patch", () => {
    expect(DEFAULT_CHART_SETTINGS.tradePillSide).toBe("left");
    useAppStore.getState().patchChartSettings({ tradePillSide: "right" });
    expect(useAppStore.getState().chartSettings.tradePillSide).toBe("right");
  });
});

describe("clampCloseFraction", () => {
  test("keeps in-range fractions and clamps the rest", () => {
    expect(CLOSE_FRACTIONS).toEqual([0.25, 0.5, 0.75]);
    expect(clampCloseFraction(0.25)).toBe(0.25);
    expect(clampCloseFraction(2)).toBe(1);
    expect(clampCloseFraction(-1)).toBe(0);
    expect(clampCloseFraction(Number.NaN)).toBe(0);
  });
});

describe("dispatchClosePositionFraction", () => {
  test("partial close is not available for live accounts", async () => {
    useAppStore.setState({ connectedBroker: "binance" });
    useLiveStore.setState({ attached: true, profileId: "binance-testnet", environment: "testnet" });
    const result = await dispatchClosePositionFraction("BTCUSDT", 0.25);
    expect(result).toEqual({ ok: false, error: "partial_close_unavailable" });
  });

  test("a zero fraction is also rejected as unavailable", async () => {
    useAppStore.setState({ connectedBroker: "binance" });
    useLiveStore.setState({ attached: true, profileId: "binance-testnet", environment: "testnet" });
    const result = await dispatchClosePositionFraction("BTCUSDT", 0);
    expect(result).toEqual({ ok: false, error: "partial_close_unavailable" });
  });
});

describe("dispatchReversePosition", () => {
  test("never sends a close-then-open sequence when disconnected", async () => {
    const close = jest.spyOn(liveApi, "closePosition");
    const submit = jest.spyOn(liveApi, "submitOrder");
    const reverse = jest.spyOn(liveApi, "reversePosition");
    const result = await dispatchReversePosition({
      idOrSymbol: "BTCUSDT",
      symbol: "BTCUSDT",
      side: "long",
      qty: 2,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("not_connected");
    expect(close).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(reverse).not.toHaveBeenCalled();
  });

  test("a connected reverse uses only the dedicated reverse endpoint", async () => {
    useAppStore.setState({ connectedBroker: "binance" });
    useLiveStore.setState({
      attached: true,
      profileId: "binance-testnet",
      environment: "testnet",
      phase: "ready",
      ready: true,
      executionAllowed: true,
      health: {
        submissionsFrozen: false,
        frozenReasons: [],
        execution: { killSwitch: false, frozen: false, canSubmit: true, reasons: [] },
      } as never,
    });
    const close = jest.spyOn(liveApi, "closePosition");
    const submit = jest.spyOn(liveApi, "submitOrder");
    const reverse = jest.spyOn(liveApi, "reversePosition").mockResolvedValue({
      ok: false,
      clientOrderId: "reverse-test",
      error: "Reverse is disabled. Close the position, then open the opposite side.",
    });

    await dispatchReversePosition({
      idOrSymbol: "BTCUSDT",
      symbol: "BTCUSDT",
      side: "long",
      qty: 2,
    });

    expect(reverse).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});
