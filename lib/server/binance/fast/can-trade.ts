import "server-only";

import type { EnvConfig } from "../../env/config";
import { healthSignals } from "../../health/state";
import { persistenceProfileFromConfig } from "../../profile/context";
import { getRuntime, RUNTIME_KEYS } from "../../runtime/flags";
import type { BinanceLiveManager } from "../manager";

/**
 * Single fast-path trading signal: the order channel is connected, an
 * authoritative snapshot is fresh, and the account is not frozen. The stream
 * and reconciliation are NOT part of this signal (Stage 2): a ready fast path
 * sends orders without waiting for them. Runtime flag, kill switch and
 * one-way position mode stay here because the server still rejects on them.
 */
export interface TradeGate {
  fast: boolean;
  canTrade: boolean;
  /** True while the connect/snapshot work is still in progress. */
  syncing: boolean;
  reason: string | null;
  reasons: string[];
}

export function fastTradeGate(cfg: EnvConfig, manager: BinanceLiveManager | null): TradeGate {
  const fast = cfg.fastExecution === true;
  if (!fast) {
    return { fast: false, canTrade: false, syncing: false, reason: null, reasons: [] };
  }
  const reasons: string[] = [];
  let syncing = false;
  if (!manager || manager.status !== "ready") {
    reasons.push("account manager not ready");
    syncing = true;
  }
  const channel = manager?.fastOrderChannel ?? null;
  if (!channel) {
    reasons.push("order channel unavailable");
  } else {
    const status = channel.status();
    if (!status.ready) {
      reasons.push(status.error ? `order channel failed: ${status.error}` : "order channel connecting");
      syncing = status.phase === "idle" || status.phase === "connecting";
    }
  }
  const signals = healthSignals();
  const snapshotFresh =
    signals.snapshot != null && Date.now() - signals.snapshot.fetchedAt <= cfg.gateSnapshotMaxAgeMs;
  if (!snapshotFresh) {
    reasons.push("account snapshot loading");
    syncing = true;
  }
  const profile = persistenceProfileFromConfig(cfg);
  const killSwitch = getRuntime(RUNTIME_KEYS.killSwitch, "", profile) === "true";
  if (killSwitch) reasons.push("kill switch engaged");
  const frozen = getRuntime(RUNTIME_KEYS.frozen, "", profile) === "true";
  if (frozen) {
    const frozenReason = getRuntime(RUNTIME_KEYS.frozenReason, "", profile);
    reasons.push(frozenReason || "execution frozen");
  }
  const runtimeEnabled = getRuntime(RUNTIME_KEYS.executionEnabled, "", profile) === "true";
  if (!runtimeEnabled) reasons.push("execution flag is off");
  if (signals.positionMode.mode !== "one-way" || signals.positionMode.error != null) {
    reasons.push(signals.positionMode.error ?? "position mode not verified as one-way");
  }
  const canTrade = reasons.length === 0;
  return {
    fast: true,
    canTrade,
    syncing: !canTrade && syncing,
    reason: reasons[0] ?? null,
    reasons,
  };
}
