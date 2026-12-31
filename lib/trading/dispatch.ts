import { liveApi, LiveApiError, LiveAuthError } from "@/lib/live/api";
import { redirectToLogin } from "@/lib/live/bridge";
import { clampCloseFraction } from "@/lib/trade-marks";
import { useLiveStore } from "@/lib/live/store";
import { mawsFeed } from "@/lib/maws/feed";
import { useAppStore } from "@/lib/store";
import { resolveSymbolTrading } from "@/lib/trading/symbol-settings";
import { getSymbol } from "@/lib/maws/universe";
import type { UiOrderInput } from "./ui-orders";
import type { Timeframe } from "@/types";
import { perfNow, recordFastLatency } from "./fast-latency";

/**
 * Broker dispatch boundary. All trading actions require an active, verified
 * Binance connection. When the app is disconnected, every action fails closed.
 */

export function isLiveBrokerConnected(): boolean {
  const live = useLiveStore.getState();
  return useAppStore.getState().connectedBroker === "binance" && live.attached && live.profileId !== null && live.environment !== null;
}

function notifyError(text: string): void {
  useLiveStore.getState().notify("error", text);
}

/**
 * Rounds a UI-derived price (chart crosshair, TP/SL drag) onto the symbol's
 * tick precision before it is sent. Pixel-derived prices carry float dust
 * (e.g. 49922.66422172592) that the exchange rejects as an off-tick price.
 */
function roundPriceToSymbol(symbol: string, price: number | null | undefined): number | undefined {
  if (price == null || !Number.isFinite(price)) return price == null ? undefined : price;
  const precision = getSymbol(symbol).precision;
  const factor = 10 ** precision;
  return Math.round(price * factor) / factor;
}

function describe(err: unknown): string {
  if (err instanceof LiveApiError) return err.message;
  if (err instanceof LiveAuthError) return "Session expired; sign in again";
  return String(err);
}

/**
 * Dispatch-level execution gate: mirrors the server's submission gates so a
 * halted/frozen/kill-switched system never reaches the broker from the UI.
 * Returns null when trading is allowed; returns the halt reason otherwise.
 */
export function tradingHaltReason(): string | null {
  const liveState = useLiveStore.getState();
  if (!isLiveBrokerConnected()) return "not_connected";
  if (liveState.fastExecution) {
    // Fast path uses the single canTrade signal; the stream and reconciliation
    // are not required before sending an order.
    if (!liveState.canTrade) return `Syncing... ${liveState.canTradeReason ?? "connecting"}`;
    return null;
  }
  if (liveState.phase === "switching") return "profile_switch_in_progress";
  if (liveState.phase === "degraded" || liveState.phase === "failed" || liveState.phase === "detached") {
    return liveState.reasonCode ?? "profile_runtime_unavailable";
  }
  if (liveState.profileId !== null && (!liveState.ready || liveState.phase !== "ready")) {
    return liveState.reasonCode ?? "profile_runtime_unavailable";
  }
  const { health } = liveState;
  if (!health) return "execution status unavailable";
  const ex = health.execution;
  if (ex.killSwitch) return "kill switch engaged";
  if (ex.frozen) return ex.frozenReason || "execution frozen";
  if (!ex.canSubmit) return ex.reasons[0] || "execution not allowed";
  if (health.submissionsFrozen) return health.frozenReasons[0] || "submissions frozen";
  if (!liveState.executionAllowed) return "execution not allowed";
  return null;
}

/**
 * The submitted order can target a symbol that is not the active pane (a
 * watchlist row, a second chart). The subscription that gates it belongs to the
 * pane showing that symbol, so resolve the time frame from there and only fall
 * back to the active pane. Without this a live market looked `idle` — and the
 * order was blocked — whenever the chart in front of the user showed another market.
 */
function timeframeForFeed(
  panes: ReadonlyArray<{ id: string; symbol: string; timeframe: Timeframe }>,
  activePaneId: string,
  symbol: string,
): Timeframe {
  const matching = panes.find((p) => p.symbol === symbol);
  if (matching) return matching.timeframe;
  return panes.find((p) => p.id === activePaneId)?.timeframe ?? "1D";
}

export async function dispatchSubmitOrder(input: UiOrderInput): Promise<{ ok: boolean; error?: string }> {
  const clickPerf = perfNow();
  if (!isLiveBrokerConnected()) {
    notifyError("Connect to a Binance profile to submit orders");
    return { ok: false, error: "not_connected" };
  }
  const state = useAppStore.getState();
  const tf = timeframeForFeed(state.panes, state.activePaneId, input.symbol);
  const feedStatus = mawsFeed.getKlineStatus(input.symbol, tf);
  if (feedStatus !== "live") {
    notifyError(`Trading halted: market data ${feedStatus}`);
    return { ok: false, error: `feed_${feedStatus}` };
  }

  const halt = tradingHaltReason();
  if (halt !== null) {
    notifyError(`Trading halted: ${halt}`);
    return { ok: false, error: "trading_halted" };
  }

  const fast = useLiveStore.getState().fastExecution;
  try {
    const type = input.type === "limit" ? "LIMIT" : input.type === "stop" ? "STOP_MARKET" : "MARKET";
    const orderPrice = roundPriceToSymbol(input.symbol, input.price);
    const sentPerf = perfNow();
    const res = await liveApi.submitOrder({
      symbol: input.symbol,
      side: input.side === "buy" ? "BUY" : "SELL",
      type: type as "MARKET" | "LIMIT" | "STOP_MARKET",
      qty: String(input.qty),
      price: input.type === "limit" && orderPrice != null ? String(orderPrice) : undefined,
      stopPrice: input.type === "stop" && orderPrice != null ? String(orderPrice) : undefined,
      leverage: resolveSymbolTrading(input.symbol).leverage,
      clientOrderId: input.clientOrderId,
    });
    const ackPerf = perfNow();
    // Fast path: the response carries the new state keyed by clientOrderId /
    // orderId; apply it directly so the UI updates in the same tick.
    if (res.state) {
      useLiveStore.getState().applyFastState({ state: res.state, trade: res.trade });
      useLiveStore.getState().removePendingOrder(input.clientOrderId);
    }
    const uiPerf = perfNow();
    if (fast) {
      recordFastLatency({
        clientOrderId: input.clientOrderId,
        symbol: input.symbol,
        side: input.side,
        type: input.type,
        ok: res.ok === true,
        error: res.ok ? undefined : res.error,
        clickToSentMs: Math.round((sentPerf - clickPerf) * 10) / 10,
        sentToAckMs: Math.round((ackPerf - sentPerf) * 10) / 10,
        ackToUiMs: Math.round((uiPerf - ackPerf) * 10) / 10,
        clickToUiMs: Math.round((uiPerf - clickPerf) * 10) / 10,
        at: Date.now(),
      });
    }
    if (!res.ok) {
      if (fast) useLiveStore.getState().removePendingOrder(input.clientOrderId);
      notifyError(res.error ?? "Order rejected");
      return { ok: false, error: res.error };
    }
    return { ok: true };
  } catch (err) {
    if (fast) useLiveStore.getState().removePendingOrder(input.clientOrderId);
    if (err instanceof LiveAuthError) {
      redirectToLogin();
      return { ok: false, error: "unauthenticated" };
    }
    notifyError(describe(err));
    return { ok: false, error: describe(err) };
  }
}

export async function dispatchCancelOrder(id: string): Promise<{ ok: boolean; error?: string }> {
  if (!isLiveBrokerConnected()) {
    notifyError("Connect to a Binance profile to cancel orders");
    return { ok: false, error: "not_connected" };
  }
  const halt = tradingHaltReason();
  if (halt !== null) {
    notifyError(`Trading halted: ${halt}`);
    return { ok: false, error: "trading_halted" };
  }
  const order = useLiveStore.getState().orders.find((o) => o.id === id);
  if (!order) return { ok: false, error: "Order not found" };
  try {
    const res = await liveApi.cancelOrder(id, order.symbol);
    if (res.state) useLiveStore.getState().applyFastState({ state: res.state, trade: res.trade });
    if (!res.ok) {
      notifyError(res.error ?? "Cancel rejected");
      return { ok: false, error: res.error };
    }
    return { ok: true };
  } catch (err) {
    notifyError(describe(err));
    return { ok: false, error: describe(err) };
  }
}

export async function dispatchClosePosition(idOrSymbol: string): Promise<{ ok: boolean; error?: string }> {
  if (!isLiveBrokerConnected()) {
    notifyError("Connect to a Binance profile to close positions");
    return { ok: false, error: "not_connected" };
  }
  try {
    const res = await liveApi.closePosition(idOrSymbol);
    if (res.state) useLiveStore.getState().applyFastState({ state: res.state, trade: res.trade });
    if (!res.ok) {
      notifyError(res.error ?? "Close rejected");
      return { ok: false, error: res.error };
    }
    return { ok: true };
  } catch (err) {
    notifyError(describe(err));
    return { ok: false, error: describe(err) };
  }
}

/**
 * Partial close is not available for live accounts.
 * The parameter is preserved so callers compile without changes.
 */
export async function dispatchClosePositionFraction(
  _idOrSymbol: string,
  _fraction: number,
): Promise<{ ok: boolean; error?: string }> {
  if (!isLiveBrokerConnected()) {
    notifyError("Connect Testnet or Live to close positions");
    return { ok: false, error: "not_connected" };
  }
  notifyError("Partial close is not available for exchange accounts");
  return { ok: false, error: "partial_close_unavailable" };
}

export async function dispatchReversePosition(input: {
  idOrSymbol: string;
  symbol: string;
  side: "long" | "short";
  qty: number;
}): Promise<{ ok: boolean; error?: string }> {
  if (!isLiveBrokerConnected()) {
    notifyError("Connect Testnet or Live to reverse a position");
    return { ok: false, error: "not_connected" };
  }
  const halt = tradingHaltReason();
  if (halt !== null) {
    notifyError(`Trading halted: ${halt}`);
    return { ok: false, error: "trading_halted" };
  }
  try {
    const qty = String(Math.abs(input.qty));
    const result = await liveApi.reversePosition({
      symbol: input.symbol,
      newQty: qty,
      expectedPositionQty: qty,
      expectedPositionSide: input.side,
      clientOrderId: crypto.randomUUID(),
    });
    if (!result.ok) {
      notifyError(result.error ?? "Reverse rejected");
      return { ok: false, error: result.error ?? "Reverse rejected" };
    }
    if (result.error) notifyError(result.error);
    return { ok: true, error: result.error };
  } catch (err) {
    const message = describe(err);
    notifyError(message);
    return { ok: false, error: message };
  }
}

export async function dispatchProtect(
  symbol: string,
  tpPrice?: number | null,
  slPrice?: number | null,
): Promise<{ ok: boolean; error?: string }> {
  if (!isLiveBrokerConnected()) {
    notifyError("Connect to a Binance profile to set TP/SL");
    return { ok: false, error: "not_connected" };
  }
  const halt = tradingHaltReason();
  if (halt !== null) {
    notifyError(`Trading halted: ${halt}`);
    return { ok: false, error: "trading_halted" };
  }
  const roundedTp = roundPriceToSymbol(symbol, tpPrice);
  const roundedSl = roundPriceToSymbol(symbol, slPrice);
  // Reflect the dragged leg(s) immediately so the chart/pill reads as instant;
  // the store drops each leg once the broker-confirmed position matches it.
  // Rolled back below if the request is rejected.
  const store = useLiveStore.getState();
  const optimisticLegs: Array<"tp" | "sl"> = [];
  if (roundedTp !== undefined) {
    store.setOptimisticExit(symbol, "tp", roundedTp);
    optimisticLegs.push("tp");
  }
  if (roundedSl !== undefined) {
    store.setOptimisticExit(symbol, "sl", roundedSl);
    optimisticLegs.push("sl");
  }
  void optimisticLegs;
  try {
    const res = await liveApi.protect({
      symbol,
      tpPrice: roundedTp != null ? String(roundedTp) : undefined,
      slPrice: roundedSl != null ? String(roundedSl) : undefined,
    });
    if (res.state) {
      useLiveStore.getState().applyFastState({ state: res.state, trade: res.trade });
    }
    // Partial success: keep the working leg, roll back only the failed leg.
    const tpFailed = roundedTp !== undefined && res.tp?.ok === false;
    const slFailed = roundedSl !== undefined && res.sl?.ok === false;
    if (tpFailed) useLiveStore.getState().clearOptimisticExit(symbol, "tp");
    if (slFailed) useLiveStore.getState().clearOptimisticExit(symbol, "sl");
    if (tpFailed || slFailed) {
      const failedLegs = [tpFailed ? `TP: ${res.tp?.error ?? "rejected"}` : null, slFailed ? `SL: ${res.sl?.error ?? "rejected"}` : null]
        .filter(Boolean)
        .join("; ");
      const kept = !tpFailed && roundedTp !== undefined ? " (TP is active)" : !slFailed && roundedSl !== undefined ? " (SL is active)" : "";
      const msg = `Protective order failed${kept}: ${failedLegs}`;
      notifyError(msg);
      return { ok: false, error: msg };
    }
    const warning = res.tp?.error ?? res.sl?.error ?? res.error;
    if (warning) notifyError(warning);
    return { ok: true };
  } catch (err) {
    for (const leg of optimisticLegs) useLiveStore.getState().clearOptimisticExit(symbol, leg);
    notifyError(describe(err));
    return { ok: false, error: describe(err) };
  }
}

export async function dispatchRemoveProtection(symbol: string): Promise<{ ok: boolean; error?: string }> {
  if (!isLiveBrokerConnected()) {
    notifyError("Connect to a Binance profile to remove TP/SL");
    return { ok: false, error: "not_connected" };
  }
  try {
    const res = await liveApi.removeProtection(symbol);
    if (res.state) useLiveStore.getState().applyFastState({ state: res.state, trade: res.trade });
    if (!res.ok) {
      notifyError(res.error ?? "Could not remove protective orders");
      return { ok: false, error: res.error };
    }
    // A pending optimistic leg must not mask the removal until its TTL.
    const store = useLiveStore.getState();
    store.clearOptimisticExit(symbol, "tp");
    store.clearOptimisticExit(symbol, "sl");
    return { ok: true };
  } catch (err) {
    notifyError(describe(err));
    return { ok: false, error: describe(err) };
  }
}

// Re-export clampCloseFraction for callers that import it transitively.
export { clampCloseFraction };
