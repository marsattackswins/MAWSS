import "server-only";

import { accountDto, accountMetricsDto, fillsDto, ordersDto, pendingFillsDto, positionsDto } from "../dto";
import { stateMismatchEntries } from "../state";
import { syncWarningSymbols } from "../../../trading/fast-safety";
import { publishLive } from "../sse";
import { activeProfileConfig, profileCoordinator } from "../../profile/coordinator";
import type { EnvConfig } from "../../env/config";
import type { BinanceLiveManager } from "../manager";
import type { TradeGate } from "./can-trade";
import { fastTradeGate } from "./can-trade";
import { executionDecision } from "../../gates/execution";

export interface TradeStatePayload {
  fast: boolean;
  canTrade: boolean;
  syncing: boolean;
  reason: string | null;
}

export function tradeGateFor(cfg: EnvConfig, manager: BinanceLiveManager | null): TradeGate {
  if (cfg.fastExecution === true) return fastTradeGate(cfg, manager);
  const decision = executionDecision(cfg);
  return {
    fast: false,
    canTrade: decision.canSubmit,
    syncing: false,
    reason: decision.reasons[0] ?? null,
    reasons: decision.reasons,
  };
}

export function currentTradeGate(): TradeGate {
  const manager = profileCoordinator().getActiveManager();
  const cfg = manager?.cfg ?? activeProfileConfig();
  return tradeGateFor(cfg, manager);
}

export function tradeStatePayload(gate: TradeGate): TradeStatePayload {
  return { fast: gate.fast, canTrade: gate.canTrade, syncing: gate.syncing, reason: gate.reason };
}

export function fastStatePayload(manager: BinanceLiveManager) {
  const gate = tradeGateFor(manager.cfg, manager);
  const now = Date.now();
  return {
    state: {
      account: accountDto(),
      accountMetrics: accountMetricsDto(),
      positions: positionsDto(),
      pendingFills: pendingFillsDto(),
      orders: ordersDto(),
      fills: fillsDto(50),
      syncWarning: syncWarningSymbols(stateMismatchEntries(), now),
      ...tradeStatePayload(gate),
    },
    trade: tradeStatePayload(gate),
  };
}

/** Pushes the full authoritative state right after a fast order response. */
export function publishFastState(manager: BinanceLiveManager): void {
  publishLive("fast-state", fastStatePayload(manager));
}
