import "server-only";

import { alert } from "../alerts/dispatch";
import { audit } from "../audit/log";
import {
  activePersistenceProfile,
  assertPersistenceProfile,
  type PersistenceProfile,
} from "../profile/context";
import { findByClientOrderId, updateIntent } from "./intents";
import { deleteProtectionIntent } from "./protection";
import { liveState } from "./state";
import type { BinanceOrder } from "./types";
import type { OrderResult } from "./orders";
import {
  EXIT_MUTATION_MAX_ATTEMPTS,
  exitRetryDelayMs,
  transientRetryHintMs,
} from "./retry";

export interface EmergencyPosition {
  symbol: string;
  positionAmt: string;
}

/** Conditional-order view of the exchange, kept narrow on purpose. */
export interface EmergencyAlgoOrder {
  clientAlgoId: string;
  symbol: string;
  /** closePosition orders are the leftovers an operator must clear. */
  closePosition?: boolean;
}

export interface EmergencyFlattenDeps {
  getOpenOrders(): Promise<BinanceOrder[]>;
  getOpenAlgoOrders(symbol: string): Promise<EmergencyAlgoOrder[]>;
  getOpenPositions(): Promise<EmergencyPosition[]>;
  cancelAllOpenOrders(symbol: string): Promise<BinanceOrder[]>;
  cancelAllAlgoOrders(symbol: string): Promise<unknown>;
  closePosition(symbol: string, positionAmt: string): Promise<OrderResult>;
  emit?(event: string, data: unknown): void;
  /** Test seam for retry backoff waits. */
  sleep?(ms: number): Promise<void>;
}

interface RetryContext {
  accountId: string;
  triggeredBy: string;
  action: string;
  symbol?: string;
}

/**
 * Retries a transient failure of an already-safe exit REST call inside the
 * emergency flatten sequence. Non-transient errors (4xx, 418, breaker open)
 * propagate at once to the existing failure reporting.
 */
async function retryExit<T>(
  operation: () => Promise<T>,
  deps: EmergencyFlattenDeps,
  context: RetryContext,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (err) {
      const hint = transientRetryHintMs(err);
      if (hint == null || attempt >= EXIT_MUTATION_MAX_ATTEMPTS) throw err;
      const delayMs = exitRetryDelayMs(attempt, hint);
      audit("operator", "emergency.flatten.retrying", {
        ...context,
        attempt,
        maxAttempts: EXIT_MUTATION_MAX_ATTEMPTS,
        delayMs,
        error: String(err),
      });
      await (deps.sleep ?? defaultSleep)(delayMs);
    }
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface EmergencyFlattenFailure {
  action:
    | "snapshot_orders"
    | "cancel_orders"
    | "cancel_algo_orders"
    | "verify_algo_orders"
    | "close_position";
  symbol?: string;
  error: string;
}

export interface EmergencyFlattenSummary {
  accountId: string;
  triggeredBy: string;
  startedAt: number;
  finishedAt: number;
  canceledOrderIds: string[];
  closedPositions: Array<{ symbol: string; result: OrderResult }>;
  failures: EmergencyFlattenFailure[];
  /** Conditional orders still open after the retry; operators must clear them. */
  remainingAlgoOrders: Array<{ symbol: string; clientAlgoId: string }>;
}

/** Outcome of one cancellation round for a single symbol. */
interface AlgoCancelAttempt {
  /** Orders the exchange listed as open before the cancel was issued. */
  seen: EmergencyAlgoOrder[];
  /** Orders still listed as open after the cancel. */
  remaining: EmergencyAlgoOrder[];
  /** Honest description of every failed step, or null when fully confirmed. */
  error: string | null;
}

const inFlight = new Map<string, Promise<EmergencyFlattenSummary>>();

/**
 * Emergency action only. It intentionally does not call normal order
 * submission/cancellation methods, so kill switches, uncertainty freezes, and
 * normal circuit breakers cannot prevent an attempt to reduce exposure.
 */
export function cancelAllAndFlatten(
  accountId: string,
  deps: EmergencyFlattenDeps,
  triggeredBy: string,
  profile: PersistenceProfile = activePersistenceProfile(),
): Promise<EmergencyFlattenSummary> {
  assertPersistenceProfile(profile);
  const existing = inFlight.get(accountId);
  if (existing) return existing;

  const run = executeFlatten(accountId, deps, triggeredBy, profile);
  inFlight.set(accountId, run);
  void run.finally(() => {
    if (inFlight.get(accountId) === run) inFlight.delete(accountId);
  });
  return run;
}

async function executeFlatten(
  accountId: string,
  deps: EmergencyFlattenDeps,
  triggeredBy: string,
  profile: PersistenceProfile,
): Promise<EmergencyFlattenSummary> {
  assertPersistenceProfile(profile);
  const startedAt = Date.now();
  const canceledOrderIds: string[] = [];
  const closedPositions: Array<{ symbol: string; result: OrderResult }> = [];
  const failures: EmergencyFlattenFailure[] = [];

  audit("operator", "emergency.flatten.started", { accountId, triggeredBy, startedAt });

  let openOrders: BinanceOrder[] = [];
  try {
    openOrders = await retryExit(() => deps.getOpenOrders(), deps, {
      accountId,
      triggeredBy,
      action: "snapshot_orders",
    });
  } catch (err) {
    failures.push({ action: "snapshot_orders", error: String(err) });
    audit("operator", "emergency.flatten.failure", { accountId, triggeredBy, action: "snapshot_orders", error: String(err) });
  }

  let positions: EmergencyPosition[] = [];
  try {
    positions = await retryExit(() => deps.getOpenPositions(), deps, {
      accountId,
      triggeredBy,
      action: "snapshot_positions",
    });
  } catch (err) {
    failures.push({ action: "close_position", error: `Unable to snapshot positions: ${String(err)}` });
    audit("operator", "emergency.flatten.failure", { accountId, triggeredBy, action: "close_position", error: String(err) });
  }

  // Order matters: regular cancels first so nothing else works the position,
  // then the reduce-only close that removes the exposure, and only then the
  // best-effort conditional-order cleanup. A slow or failed algo cancel can
  // never delay the close.
  const symbols = [...new Set([
    ...openOrders.map((order) => order.symbol),
    ...positions.map((position) => position.symbol),
  ])];
  await cancelRegularOrders(accountId, deps, triggeredBy, openOrders, canceledOrderIds, failures, profile);
  const closedSymbols = await closeOpenPositions(
    accountId,
    deps,
    triggeredBy,
    positions,
    closedPositions,
    failures,
    profile,
  );
  const algoAttempts = await cancelAlgoOrders(
    accountId,
    deps,
    triggeredBy,
    symbols,
    canceledOrderIds,
    failures,
    profile,
  );
  const remainingAlgoOrders = await retryAlgoCancels(
    accountId,
    deps,
    triggeredBy,
    algoAttempts,
    closedSymbols,
    canceledOrderIds,
    failures,
    profile,
  );

  const finishedAt = Date.now();
  const summary = {
    accountId,
    triggeredBy,
    startedAt,
    finishedAt,
    canceledOrderIds,
    closedPositions,
    failures,
    remainingAlgoOrders,
  };
  audit("operator", "emergency.flatten.completed", summary);
  return summary;
}

/** Cancels every regular (non-algo) working order, symbol by symbol. */
async function cancelRegularOrders(
  accountId: string,
  deps: EmergencyFlattenDeps,
  triggeredBy: string,
  openOrders: BinanceOrder[],
  canceledOrderIds: string[],
  failures: EmergencyFlattenFailure[],
  profile: PersistenceProfile,
): Promise<void> {
  assertPersistenceProfile(profile);
  for (const symbol of new Set(openOrders.map((order) => order.symbol))) {
    const symbolOrders = openOrders.filter((order) => order.symbol === symbol && order.kind !== "algo");
    if (symbolOrders.length === 0) continue;
    try {
      const canceled = await retryExit(() => deps.cancelAllOpenOrders(symbol), deps, {
        accountId,
        triggeredBy,
        action: "cancel_orders",
        symbol,
      });
      for (const order of canceled.length > 0 ? canceled : symbolOrders) {
        canceledOrderIds.push(order.clientOrderId);
        const intent = findByClientOrderId(order.clientOrderId, profile);
        if (intent && !["FILLED", "REJECTED", "EXPIRED"].includes(intent.status)) {
          updateIntent(order.clientOrderId, { status: "CANCELED", exchangeOrderId: order.orderId, lastState: JSON.stringify({ source: "emergency_flatten" }) }, Date.now(), profile);
        }
        markOrderCanceled(order.clientOrderId);
        deps.emit?.("order-update", { clientOrderId: order.clientOrderId, status: "CANCELED", kind: "order" });
      }
      audit("operator", "emergency.orders.cancelled", { accountId, triggeredBy, symbol, count: canceled.length });
    } catch (err) {
      failures.push({ action: "cancel_orders", symbol, error: String(err) });
      audit("operator", "emergency.flatten.failure", { accountId, triggeredBy, action: "cancel_orders", symbol, error: String(err) });
    }
  }
}

/**
 * Best-effort conditional-order cleanup for the known symbols. Runs after the
 * close, so a failure here is reported without ever blocking the reduce-only
 * exit; retryAlgoCancels verifies and retries once.
 */
async function cancelAlgoOrders(
  accountId: string,
  deps: EmergencyFlattenDeps,
  triggeredBy: string,
  symbols: string[],
  canceledOrderIds: string[],
  failures: EmergencyFlattenFailure[],
  profile: PersistenceProfile,
): Promise<Map<string, AlgoCancelAttempt>> {
  assertPersistenceProfile(profile);
  const attempts = new Map<string, AlgoCancelAttempt>();
  for (const symbol of symbols) {
    let attempt: AlgoCancelAttempt;
    try {
      attempt = await attemptAlgoCancel(symbol, deps, { accountId, triggeredBy });
    } catch (err) {
      attempt = { seen: [], remaining: [], error: String(err) };
    }
    attempts.set(symbol, attempt);
    if (attempt.error) {
      failures.push({ action: "cancel_algo_orders", symbol, error: attempt.error });
      audit("operator", "emergency.flatten.failure", { accountId, triggeredBy, action: "cancel_algo_orders", symbol, error: attempt.error });
      continue;
    }
    for (const order of attempt.seen) {
      canceledOrderIds.push(order.clientAlgoId);
      const intent = findByClientOrderId(order.clientAlgoId, profile);
      if (intent && !["FILLED", "REJECTED", "EXPIRED"].includes(intent.status)) {
        updateIntent(order.clientAlgoId, { status: "CANCELED", lastState: JSON.stringify({ source: "emergency_flatten", kind: "algo" }) }, Date.now(), profile);
      }
      markOrderCanceled(order.clientAlgoId);
      deps.emit?.("order-update", { clientOrderId: order.clientAlgoId, status: "CANCELED", kind: "algo" });
    }
    deleteProtectionIntent(symbol, profile);
    audit("operator", "emergency.algo_orders.cancelled", { accountId, triggeredBy, symbol, count: attempt.seen.length });
  }
  return attempts;
}

/** One cancel round: list, cancel all conditional orders, then verify. */
async function attemptAlgoCancel(
  symbol: string,
  deps: EmergencyFlattenDeps,
  context: { accountId: string; triggeredBy: string },
): Promise<AlgoCancelAttempt> {
  const seen = await retryExit(() => deps.getOpenAlgoOrders(symbol), deps, {
    ...context,
    action: "list_algo_orders",
    symbol,
  });
  if (seen.length === 0) return { seen, remaining: [], error: null };
  let error: string | null = null;
  try {
    await retryExit(() => deps.cancelAllAlgoOrders(symbol), deps, {
      ...context,
      action: "cancel_algo_orders",
      symbol,
    });
  } catch (err) {
    error = String(err);
  }
  let remaining: EmergencyAlgoOrder[];
  try {
    remaining = await retryExit(() => deps.getOpenAlgoOrders(symbol), deps, {
      ...context,
      action: "verify_algo_orders",
      symbol,
    });
  } catch (err) {
    const detail = `verification failed: ${String(err)}`;
    return { seen, remaining: seen, error: error ? `${error}; ${detail}` : detail };
  }
  if (remaining.length > 0) {
    const detail = `Conditional orders remain open: ${remaining.map((order) => order.clientAlgoId).join(", ")}`;
    error = error ? `${error}; ${detail}` : detail;
  }
  return { seen, remaining, error };
}

async function closeOpenPositions(
  accountId: string,
  deps: EmergencyFlattenDeps,
  triggeredBy: string,
  positions: EmergencyPosition[],
  closedPositions: Array<{ symbol: string; result: OrderResult }>,
  failures: EmergencyFlattenFailure[],
  profile: PersistenceProfile,
): Promise<Set<string>> {
  assertPersistenceProfile(profile);
  const closedSymbols = new Set<string>();
  for (const position of positions) {
    try {
      const result = await deps.closePosition(position.symbol, position.positionAmt);
      closedPositions.push({ symbol: position.symbol, result });
      if (result.ok) {
        closedSymbols.add(position.symbol);
        deleteProtectionIntent(position.symbol, profile);
      }
      if (!result.ok && result.status !== "NO_POSITION") {
        failures.push({ action: "close_position", symbol: position.symbol, error: result.error ?? "close rejected" });
      }
      audit("operator", result.ok ? "emergency.position.close_submitted" : "emergency.flatten.failure", {
        accountId,
        triggeredBy,
        symbol: position.symbol,
        clientOrderId: result.clientOrderId,
        status: result.status,
        error: result.error,
      });
    } catch (err) {
      failures.push({ action: "close_position", symbol: position.symbol, error: String(err) });
      audit("operator", "emergency.flatten.failure", { accountId, triggeredBy, action: "close_position", symbol: position.symbol, error: String(err) });
    }
  }
  return closedSymbols;
}

/**
 * One retry after the close. Symbols whose conditional orders survived are
 * reported, alerted and returned so the operator sees them instead of a
 * "flatten complete" that hides live exit orders.
 */
async function retryAlgoCancels(
  accountId: string,
  deps: EmergencyFlattenDeps,
  triggeredBy: string,
  attempts: Map<string, AlgoCancelAttempt>,
  closedSymbols: Set<string>,
  canceledOrderIds: string[],
  failures: EmergencyFlattenFailure[],
  profile: PersistenceProfile,
): Promise<Array<{ symbol: string; clientAlgoId: string }>> {
  assertPersistenceProfile(profile);
  const remainingAlgoOrders: Array<{ symbol: string; clientAlgoId: string }> = [];
  for (const [symbol, first] of attempts) {
    if (first.error === null && first.remaining.length === 0) continue;
    let retry: AlgoCancelAttempt;
    try {
      retry = await attemptAlgoCancel(symbol, deps, { accountId, triggeredBy });
    } catch (err) {
      retry = { seen: [], remaining: [], error: String(err) };
    }
    if (retry.remaining.length === 0) {
      for (const order of retry.seen) {
        canceledOrderIds.push(order.clientAlgoId);
        const intent = findByClientOrderId(order.clientAlgoId, profile);
        if (intent && !["FILLED", "REJECTED", "EXPIRED"].includes(intent.status)) {
          updateIntent(order.clientAlgoId, { status: "CANCELED", lastState: JSON.stringify({ source: "emergency_flatten_retry", kind: "algo" }) }, Date.now(), profile);
        }
        markOrderCanceled(order.clientAlgoId);
        deps.emit?.("order-update", { clientOrderId: order.clientAlgoId, status: "CANCELED", kind: "algo" });
      }
      deleteProtectionIntent(symbol, profile);
      audit("operator", "emergency.algo_orders.cancelled_on_retry", { accountId, triggeredBy, symbol, count: retry.seen.length });
      continue;
    }
    const detail = retry.error ?? "Conditional orders remain open";
    failures.push({ action: "verify_algo_orders", symbol, error: detail });
    for (const order of retry.remaining) remainingAlgoOrders.push({ symbol, clientAlgoId: order.clientAlgoId });
    audit("operator", "emergency.flatten.failure", {
      accountId,
      triggeredBy,
      action: "verify_algo_orders",
      symbol,
      error: detail,
      severity: "high",
    });
    const protective = retry.remaining.filter((order) => order.closePosition !== false);
    if (closedSymbols.has(symbol) && protective.length > 0) {
      const payload = {
        symbol,
        clientAlgoIds: protective.map((order) => order.clientAlgoId),
        error: detail,
        severity: "high",
      };
      audit("operator", "emergency.position.close_with_remaining_algo_orders", { accountId, triggeredBy, ...payload });
      alert(`emergency_algo_orders_remaining:${symbol}`, payload);
    }
  }
  return remainingAlgoOrders;
}

export function resetEmergencyForTests(): void {
  inFlight.clear();
}

function markOrderCanceled(clientOrderId: string): void {
  const order = liveState().orders.get(clientOrderId);
  if (!order) return;
  const canceled = { ...order, status: "CANCELED", updateTime: Date.now() };
  liveState().orders.set(clientOrderId, canceled);
  liveState().openOrders.delete(clientOrderId);
}
