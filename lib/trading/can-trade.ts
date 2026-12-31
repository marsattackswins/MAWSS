"use client";

import { useLiveStore } from "@/lib/live/store";

export interface CanTradeView {
  fast: boolean;
  canTrade: boolean;
  syncing: boolean;
  reason: string | null;
}

/**
 * Single source for trade buttons and shortcuts.
 *
 * Fast path: reads the server canTrade signal (order channel ready + fresh
 * snapshot + not frozen). Old path: keeps the original gate from health.
 */
export function useCanTrade(): CanTradeView {
  const fast = useLiveStore((s) => s.fastExecution);
  const storeCanTrade = useLiveStore((s) => s.canTrade);
  const storeSyncing = useLiveStore((s) => s.tradeSyncing);
  const storeReason = useLiveStore((s) => s.canTradeReason);
  const live = useLiveStore((s) => s);
  if (fast) {
    return {
      fast: true,
      canTrade: storeCanTrade,
      syncing: storeSyncing,
      reason: storeReason,
    };
  }
  const connected = live.attached && live.profileId !== null && live.environment !== null;
  if (!connected) {
    return { fast: false, canTrade: false, syncing: live.phase === "switching", reason: "not connected" };
  }
  if (live.phase === "switching") {
    return { fast: false, canTrade: false, syncing: true, reason: "profile switch in progress" };
  }
  if (live.phase === "degraded" || live.phase === "failed" || live.phase === "detached") {
    return { fast: false, canTrade: false, syncing: false, reason: live.reasonCode ?? "profile unavailable" };
  }
  const health = live.health;
  if (!health) return { fast: false, canTrade: false, syncing: false, reason: "execution status unavailable" };
  const ex = health.execution;
  if (ex.killSwitch) return { fast: false, canTrade: false, syncing: false, reason: "kill switch engaged" };
  if (ex.frozen) return { fast: false, canTrade: false, syncing: false, reason: ex.frozenReason || "execution frozen" };
  if (!ex.canSubmit) return { fast: false, canTrade: false, syncing: false, reason: ex.reasons[0] || "execution not allowed" };
  if (health.submissionsFrozen) return { fast: false, canTrade: false, syncing: false, reason: health.frozenReasons[0] || "submissions frozen" };
  if (!live.executionAllowed) return { fast: false, canTrade: false, syncing: false, reason: "execution not allowed" };
  return { fast: false, canTrade: true, syncing: false, reason: null };
}

/** Button label/title for the fast syncing state. */
export function syncButtonTitle(view: CanTradeView): string | undefined {
  if (view.fast && !view.canTrade) return `Syncing... ${view.reason ?? "connecting"}`;
  return undefined;
}

/** TP/SL handles and buttons: disabled with a reason while trading is blocked. */
export function protectButtonState(view: CanTradeView): { disabled: boolean; title: string | undefined } {
  if (view.fast && !view.canTrade) {
    return { disabled: true, title: `TP/SL disabled: Syncing... ${view.reason ?? "connecting"}` };
  }
  if (!view.canTrade) return { disabled: true, title: view.reason ?? undefined };
  return { disabled: false, title: undefined };
}

/** Pure button state every trade button renders from the single signal. */
export function tradeButtonState(view: CanTradeView): {
  disabled: boolean;
  label: string | null;
  title: string | undefined;
} {
  if (view.fast && !view.canTrade) {
    return { disabled: true, label: "Syncing...", title: `Syncing... ${view.reason ?? "connecting"}` };
  }
  return { disabled: !view.canTrade, label: null, title: view.reason ?? undefined };
}
