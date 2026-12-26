import "server-only";

import { getDb } from "../db/connection";
import {
  activePersistenceProfile,
  assertPersistenceProfile,
  type PersistenceProfile,
} from "../profile/context";
import { add, div, eq, isNegative, isZero, mul, parseDec, toStr, type Dec } from "./decimal";
import type {
  AccountResponse,
  AccountUpdateEvent,
  AlgoUpdateEvent,
  BinanceAlgoOrder,
  BinanceOrder,
  OrderTradeUpdateEvent,
  PositionRiskRow,
} from "./types";
import { deleteProtectionIntent } from "./protection";

export interface LiveAccount {
  totalWalletBalance: string;
  availableBalance: string;
  unrealizedProfit: string;
  marginBalance: string;
  /** Exchange snapshot values used together for margin-health risk checks. */
  maintenanceMargin: string;
  marginHealthBalance: string;
  marginHealthFetchedAt: number;
  /** True while marginBalance still holds the exchange-reported value.
   *  ACCOUNT_UPDATE events recompute it locally, downgrading the source. */
  marginFromExchange: boolean;
  fetchedAt: number;
}

export interface LivePosition {
  symbol: string;
  side: "long" | "short";
  qty: string;
  entryPrice: string;
  markPrice: string;
  unrealizedProfit: string;
  /**
   * Provenance of unrealizedProfit: "exchange" = mark-derived via
   * applyMarkPrice (current quote); "fill-fallback" = the fill-time `up`
   * snapshot from ACCOUNT_UPDATE, kept only until a fresh mark arrives.
   * Product code always sets this; optional only for legacy fixtures.
   */
  markPriceSource?: "exchange" | "fill-fallback";
  leverage: string;
  liquidationPrice: string;
  notional: string;
  marginType?: string;
  isolatedMargin?: string;
  isolatedWallet?: string;
  /** Last authoritative position-risk snapshot (includes liquidation price). */
  riskSnapshotFetchedAt?: number;
  updatedAt: number;
}

export interface LiveOrder {
  clientOrderId: string;
  exchangeOrderId: number | null;
  algoId?: number | null;
  kind: "order" | "algo";
  symbol: string;
  side: "BUY" | "SELL";
  type: string;
  status: string;
  price: string;
  stopPrice: string;
  origQty: string;
  executedQty: string;
  avgPrice: string;
  reduceOnly: boolean;
  closePosition: boolean;
  time: number;
  updateTime: number;
}

export interface LiveFill {
  /** Binance trade id, or a deterministic fallback for legacy fixtures. */
  tradeId: string;
  ts: number;
  exchangeOrderId: number | null;
  clientOrderId: string;
  symbol: string;
  side: "BUY" | "SELL";
  qty: string;
  price: string;
  realizedPnl: string;
  /** Commission charged for this fill, as reported (positive magnitude). */
  fee?: string;
  /** Asset the commission was charged in. */
  feeAsset?: string;
  source: "stream" | "rest";
}

export interface LiveState {
  account: LiveAccount | null;
  positions: Map<string, LivePosition>;
  openOrders: Map<string, LiveOrder>;
  orders: Map<string, LiveOrder>;
  fills: LiveFill[];
  lastEventTime: number | null;
  snapshotAt: number | null;
  /** Last leverage seen per symbol via ACCOUNT_CONFIG_UPDATE (fill events
   *  carry no leverage, so this seeds correct rows between snapshots). */
  symbolLeverage: Map<string, string>;
}

const WORKING_STATUSES = new Set(["NEW", "PARTIALLY_FILLED"]);

/**
 * Conditional-order trust flags per symbol. Algo orders are only visible
 * through a per-symbol read, so a failed refresh must never leave a position
 * looking protected (or let its intent be deleted): the symbol stays stale
 * until a read succeeds.
 */
const algoStateStale = new Set<string>();

/**
 * Conditional orders left behind by a position that went flat. Ids are added
 * while a cleanup runs and survive a failed attempt so a later position can
 * never be declared protected by an old exit order.
 */
const orphanAlgoOrderIds = new Map<string, Set<string>>();
const orphanAlgoCleanupPending = new Set<string>();

function createEmpty(): LiveState {
  return {
    account: null,
    positions: new Map(),
    openOrders: new Map(),
    orders: new Map(),
    fills: [],
    lastEventTime: null,
    snapshotAt: null,
    symbolLeverage: new Map(),
  };
}

let state = createEmpty();

export function liveState(): LiveState {
  return state;
}

export function clearLiveState(): void {
  state = createEmpty();
  algoStateStale.clear();
  orphanAlgoOrderIds.clear();
  orphanAlgoCleanupPending.clear();
}

export function resetLiveStateForTests(): void {
  clearLiveState();
}

export function markAlgoStateStale(symbol: string): void {
  algoStateStale.add(symbol);
}

export function markAlgoStateFresh(symbol: string): void {
  algoStateStale.delete(symbol);
}

export function isAlgoStateStale(symbol: string): boolean {
  return algoStateStale.has(symbol);
}

export function beginAlgoOrphanCleanup(symbol: string, clientAlgoIds: Iterable<string>): void {
  orphanAlgoCleanupPending.add(symbol);
  const ids = orphanAlgoOrderIds.get(symbol) ?? new Set<string>();
  for (const id of clientAlgoIds) ids.add(id);
  orphanAlgoOrderIds.set(symbol, ids);
}

export function finishAlgoOrphanCleanup(symbol: string, remainingClientAlgoIds: Iterable<string>): void {
  orphanAlgoCleanupPending.delete(symbol);
  const remaining = new Set(remainingClientAlgoIds);
  if (remaining.size === 0) orphanAlgoOrderIds.delete(symbol);
  else orphanAlgoOrderIds.set(symbol, remaining);
}

export function isAlgoOrphanCleanupPending(symbol: string): boolean {
  return orphanAlgoCleanupPending.has(symbol);
}

/** A leftover exit order can never count as protection for a later position. */
export function isOrphanedAlgoOrder(symbol: string, clientOrderId: string): boolean {
  return orphanAlgoOrderIds.get(symbol)?.has(clientOrderId) ?? false;
}

/**
 * True while a symbol has a leftover exit leg that is confirmed live on the
 * exchange or whose cancellation is not yet confirmed. New exposure on the
 * symbol is blocked until cleanup finishes so a stale closePosition leg can
 * never close a fresh position.
 */
export function hasOrphanAlgoOrders(symbol: string): boolean {
  return (orphanAlgoOrderIds.get(symbol)?.size ?? 0) > 0 || orphanAlgoCleanupPending.has(symbol);
}

/** Marks a locally known order terminal after a confirmed exchange cancel. */
export function markOrderCanceledLocally(clientOrderId: string): void {
  const order = state.orders.get(clientOrderId);
  if (!order) return;
  state.orders.set(clientOrderId, { ...order, status: "CANCELED", updateTime: Date.now() });
  state.openOrders.delete(clientOrderId);
}

export function grossExposureUsd(): number {
  let total = 0;
  for (const p of state.positions.values()) {
    const qty = Number(p.qty);
    const mark = Number(p.markPrice) || Number(p.entryPrice);
    total += Math.abs(qty * mark);
  }
  return total;
}

export function balanceUsd(): number {
  return state.account ? Number(state.account.totalWalletBalance) : 0;
}

export function openPositionCount(): number {
  let count = 0;
  for (const p of state.positions.values()) {
    if (Number(p.qty) !== 0) count++;
  }
  return count;
}

function num(s: string): Dec {
  return parseDec(s || "0");
}

export function applyAccountSnapshot(account: AccountResponse, now = Date.now()): void {
  state.account = {
    totalWalletBalance: account.totalWalletBalance,
    availableBalance: account.availableBalance,
    unrealizedProfit: account.totalUnrealizedProfit,
    marginBalance: account.totalMarginBalance,
    maintenanceMargin: account.totalMaintMargin ?? "",
    marginHealthBalance: account.totalMarginBalance,
    marginHealthFetchedAt: now,
    marginFromExchange: true,
    fetchedAt: now,
  };
}

export function applyPositionSnapshot(rows: PositionRiskRow[], now = Date.now()): void {
  state.positions.clear();
  for (const r of rows) {
    const amt = num(r.positionAmt);
    if (isZero(amt)) continue;
    const absQty = isNegative(amt) ? toStr({ units: -amt.units, scale: amt.scale }) : toStr(amt);
    state.positions.set(r.symbol, {
      symbol: r.symbol,
      side: isNegative(amt) ? "short" : "long",
      qty: absQty,
      entryPrice: r.entryPrice,
      markPrice: r.markPrice,
      unrealizedProfit: r.unRealizedProfit,
      markPriceSource: "exchange",
      leverage: r.leverage,
      liquidationPrice: r.liquidationPrice,
      notional: r.notional ?? "",
      marginType: r.marginType,
      isolatedMargin: r.isolatedMargin,
      isolatedWallet: r.isolatedWallet,
      riskSnapshotFetchedAt: now,
      updatedAt: now,
    });
  }
}

/**
 * Refreshes a position's mark price and recomputes unrealized PnL from the
 * new mark. Keeps leverage/liquidation/notional from the last authoritative
 * snapshot so a lightweight poll never erases richer exchange fields.
 */
/** Returns true when the position's displayed values changed. */
export function applyMarkPrice(symbol: string, markPrice: string, now = Date.now()): boolean {
  const pos = state.positions.get(symbol);
  if (!pos || !Number.isFinite(Number(markPrice)) || Number(markPrice) <= 0) return false;
  const notional = Number(pos.qty) * Number(markPrice);
  const pnl = (Number(markPrice) - Number(pos.entryPrice)) * Number(pos.qty) * (pos.side === "short" ? -1 : 1);
  // Repair the 1x placeholder left by fill events before the first
  // authoritative position-risk snapshot arrives.
  const leverage = state.symbolLeverage.get(symbol) ?? pos.leverage;
  state.positions.set(symbol, {
    ...pos,
    markPrice: String(markPrice),
    unrealizedProfit: String(Number.isFinite(pnl) ? Number(pnl.toFixed(8)) : 0),
    markPriceSource: "exchange",
    notional: Number.isFinite(notional) ? String(Number(notional.toFixed(8))) : pos.notional,
    leverage,
    updatedAt: now,
  });
  return true;
}

/**
 * Refreshes the mark for every symbol an ACCOUNT_UPDATE touched so the
 * fill-time `up` snapshot is replaced by a mark-derived PnL again. Best-effort
 * per symbol: a failed fetch leaves the position's fill snapshot in place,
 * keeps markPriceSource at "fill-fallback" (surfaced as stale by the DTO), and
 * never invents a price. Returns the number of positions refreshed.
 */
export async function refreshPositionMarkAfterAccountUpdate(
  symbols: Iterable<string>,
  fetchMarkPrice: (symbol: string) => Promise<string>,
  now = Date.now(),
): Promise<number> {
  let refreshed = 0;
  for (const symbol of new Set(symbols)) {
    try {
      const markPrice = await fetchMarkPrice(symbol);
      if (applyMarkPrice(symbol, markPrice, now)) refreshed += 1;
    } catch {
      // Safe fallback: keep the fill-time snapshot; the next mark stream
      // event, premiumIndex poll, or reconciliation will advance the PnL.
    }
  }
  return refreshed;
}

/**
 * Records the exchange-side per-symbol leverage announced by
 * ACCOUNT_CONFIG_UPDATE (fired after POST /fapi/v1/leverage). Positions
 * created by later ACCOUNT_UPDATE fills have no leverage field, so this map
 * is the only timely source of the real value between position snapshots.
 * Returns true when an open position's displayed leverage was patched.
 */
export function applySymbolLeverage(symbol: string, leverage: string): boolean {
  const lev = Number(leverage);
  if (!Number.isFinite(lev) || lev < 1) return false;
  const normalized = String(Math.floor(lev));
  state.symbolLeverage.set(symbol, normalized);
  const pos = state.positions.get(symbol);
  if (pos && pos.leverage !== normalized) {
    state.positions.set(symbol, { ...pos, leverage: normalized });
    return true;
  }
  return false;
}

export function applyOpenOrdersSnapshot(
  rows: BinanceOrder[],
  algoRows: BinanceAlgoOrder[] = [],
  now = Date.now(),
): void {
  state.openOrders.clear();
  applyOrderRows(rows, algoRows);
  state.snapshotAt = now;
}

export function applySymbolOpenOrdersSnapshot(
  symbol: string,
  rows: BinanceOrder[],
  algoRows: BinanceAlgoOrder[],
  now = Date.now(),
): void {
  for (const [clientOrderId, order] of state.openOrders) {
    if (order.symbol === symbol) state.openOrders.delete(clientOrderId);
  }
  applyOrderRows(rows.filter((order) => order.symbol === symbol), algoRows);
  state.snapshotAt = now;
}

function applyOrderRows(rows: BinanceOrder[], algoRows: BinanceAlgoOrder[]): void {
  for (const o of rows) {
    const live = normalizeBinanceOrder(o);
    if (WORKING_STATUSES.has(live.status)) state.openOrders.set(live.clientOrderId, live);
    state.orders.set(live.clientOrderId, live);
  }
  for (const o of algoRows) {
    const live = normalizeBinanceAlgoOrder(o);
    if (WORKING_STATUSES.has(live.status)) state.openOrders.set(live.clientOrderId, live);
    state.orders.set(live.clientOrderId, live);
  }
}

export function rememberOrder(o: BinanceOrder): void {
  const live = normalizeBinanceOrder(o);
  state.orders.set(live.clientOrderId, live);
  if (WORKING_STATUSES.has(live.status)) state.openOrders.set(live.clientOrderId, live);
  else state.openOrders.delete(live.clientOrderId);
}

export function rememberAlgoOrder(o: BinanceAlgoOrder): void {
  const live = normalizeBinanceAlgoOrder(o);
  state.orders.set(live.clientOrderId, live);
  if (WORKING_STATUSES.has(live.status)) state.openOrders.set(live.clientOrderId, live);
  else state.openOrders.delete(live.clientOrderId);
}

/**
 * Records a terminal order imported from durable history (orders_log).
 * History is read-only: entries land in `orders` only, never `openOrders`,
 * and can therefore never act as execution commands or drift triggers.
 * Deferred import: avoids a state.ts <-> order-history.ts cycle.
 */
export function rememberHistoricalOrder(o: {
  clientOrderId: string;
  exchangeOrderId: number;
  symbol: string;
  side: "BUY" | "SELL";
  type: string;
  status: string;
  price: string;
  stopPrice: string;
  origQty: string;
  executedQty: string;
  avgPrice: string;
  reduceOnly: boolean;
  closePosition: boolean;
  time: number;
  updateTime: number;
}): boolean {
  if (state.orders.has(o.clientOrderId)) return false;
  state.orders.set(o.clientOrderId, {
    clientOrderId: o.clientOrderId,
    exchangeOrderId: o.exchangeOrderId,
    kind: "order",
    symbol: o.symbol,
    side: o.side,
    type: o.type,
    status: o.status,
    price: o.price,
    stopPrice: o.stopPrice,
    origQty: o.origQty,
    executedQty: o.executedQty,
    avgPrice: o.avgPrice,
    reduceOnly: o.reduceOnly,
    closePosition: o.closePosition,
    time: o.time,
    updateTime: o.updateTime,
  });
  return true;
}

export function normalizeBinanceOrder(o: BinanceOrder): LiveOrder {
  return {
    clientOrderId: o.clientOrderId,
    exchangeOrderId: o.orderId,
    kind: "order",
    symbol: o.symbol,
    side: o.side,
    type: o.type,
    status: o.status,
    price: o.price,
    stopPrice: o.stopPrice ?? "0",
    origQty: o.origQty,
    executedQty: o.executedQty,
    avgPrice: o.avgPrice ?? "0",
    reduceOnly: !!o.reduceOnly,
    closePosition: !!o.closePosition,
    time: o.time,
    updateTime: o.updateTime,
  };
}

export function normalizeBinanceAlgoOrder(o: BinanceAlgoOrder): LiveOrder {
  const actualOrderId =
    o.actualOrderId != null && o.actualOrderId !== "" && Number.isFinite(Number(o.actualOrderId))
      ? Number(o.actualOrderId)
      : null;
  return {
    clientOrderId: o.clientAlgoId,
    exchangeOrderId: actualOrderId,
    algoId: o.algoId,
    kind: "algo",
    symbol: o.symbol,
    side: o.side,
    type: o.orderType,
    status: o.algoStatus,
    price: o.price ?? "0",
    stopPrice: o.triggerPrice,
    origQty: o.quantity ?? "0",
    executedQty: o.actualQty ?? "0",
    avgPrice: o.actualPrice ?? "0",
    reduceOnly: !!o.reduceOnly,
    closePosition: !!o.closePosition,
    time: o.createTime,
    updateTime: o.updateTime,
  };
}

/**
 * Applies an ORDER_TRADE_UPDATE event. Returns fills extracted from the
 * event (last filled qty > 0) so callers can persist/emit them.
 */
export function fillExecutionKey(input: { symbol: string; tradeId?: number; exchangeOrderId: number | null; ts: number; qty: string; price: string }): string {
  return input.tradeId != null
    ? String(input.tradeId)
    : `${input.symbol}:${input.exchangeOrderId ?? "unknown"}:${input.ts}:${input.qty}:${input.price}`;
}

export function fillExists(tradeId: string, profile: PersistenceProfile = activePersistenceProfile()): boolean {
  assertPersistenceProfile(profile);
  return Boolean(getDb().prepare(`SELECT 1 FROM fills_log WHERE profile_id = ? AND trade_id = ? LIMIT 1`).get(profile.id, tradeId));
}

/** Inserts a fill only once. The unique index is the final race-safe backstop. */
export function persistFill(fill: LiveFill, profile: PersistenceProfile = activePersistenceProfile()): boolean {
  assertPersistenceProfile(profile);
  const result = getDb()
    .prepare(
      `INSERT OR IGNORE INTO fills_log
       (profile_id, ts, trade_id, exchange_order_id, client_order_id, symbol, side, qty, price, fee, fee_asset, realized_pnl, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(profile.id, fill.ts, fill.tradeId, fill.exchangeOrderId, fill.clientOrderId || null, fill.symbol, fill.side, fill.qty, fill.price, fill.fee ?? null, fill.feeAsset ?? null, fill.realizedPnl, fill.source);
  return result.changes > 0;
}

/**
 * Loads recent persisted fills into the live fill ring after a restart so
 * /api/live/state and the SSE initial state expose fills that predate the
 * current process. Rows are read newest-first and deduplicated by trade ID
 * (the DB unique index guarantees at most one row per trade ID per profile,
 * but hydration must also survive legacy rows without a trade_id key).
 */
export function hydrateFillsFromLog(profile: PersistenceProfile = activePersistenceProfile(), limit = 500): number {
  assertPersistenceProfile(profile);
  const rows = getDb()
    .prepare(
      `SELECT ts, trade_id, exchange_order_id, client_order_id, symbol, side, qty, price, realized_pnl, source
       FROM fills_log WHERE profile_id = ? ORDER BY ts DESC, id DESC LIMIT ?`,
    )
    .all(profile.id, limit) as Array<Record<string, unknown>>;
  const seen = new Set<string>();
  let hydrated = 0;
  // Rows arrive newest-first; apply oldest-first so the live ring keeps its
  // append-order invariant (fillsDto relies on it for newest-first display).
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const tradeId = typeof row.trade_id === "string" && row.trade_id !== "" ? row.trade_id : null;
    if (!tradeId || seen.has(tradeId)) continue;
    seen.add(tradeId);
    const before = state.fills.length;
    rememberFill({
      tradeId,
      ts: row.ts as number,
      exchangeOrderId: row.exchange_order_id != null ? Number(row.exchange_order_id) : null,
      clientOrderId: (row.client_order_id as string | null) ?? "",
      symbol: row.symbol as string,
      side: row.side === "SELL" ? "SELL" : "BUY",
      qty: row.qty as string,
      price: row.price as string,
      realizedPnl: (row.realized_pnl as string | null) ?? "0",
      source: row.source === "rest" ? "rest" : "stream",
    });
    if (state.fills.length > before) hydrated += 1;
  }
  return hydrated;
}

export function rememberFill(fill: LiveFill): void {
  if (state.fills.some((existing) => existing.tradeId === fill.tradeId)) return;
  state.fills.push(fill);
  if (state.fills.length > 500) state.fills.splice(0, state.fills.length - 500);
}

export function applyOrderEvent(ev: OrderTradeUpdateEvent, skipTradeIds: ReadonlySet<string> = new Set()): LiveFill[] {
  const o = ev.o;
  const prev = state.orders.get(o.c);
  const order = buildOrderFromEvent(o, prev);
  state.orders.set(o.c, order);
  if (WORKING_STATUSES.has(o.X)) state.openOrders.set(o.c, order);
  else state.openOrders.delete(o.c);
  state.lastEventTime = Math.max(state.lastEventTime ?? 0, ev.E);

  return extractFill(o, skipTradeIds);
}

export function applyAlgoOrderEvent(ev: AlgoUpdateEvent): LiveOrder | null {
  const o = ev.o;
  if (!o.caid || !o.s || !o.S || !o.X) return null;
  const previous = state.orders.get(o.caid);
  const rawActualOrderId = o.ai;
  const actualOrderId =
    rawActualOrderId != null && rawActualOrderId !== "" && Number.isFinite(Number(rawActualOrderId))
      ? Number(rawActualOrderId)
      : previous?.exchangeOrderId ?? null;
  const order: LiveOrder = {
    clientOrderId: o.caid,
    exchangeOrderId: actualOrderId,
    algoId: typeof o.aid === "number" ? o.aid : previous?.algoId ?? null,
    kind: "algo",
    symbol: o.s,
    side: o.S,
    type: o.o ?? previous?.type ?? "",
    status: o.X,
    price: typeof o.p === "string" ? o.p : previous?.price ?? "0",
    stopPrice:
      typeof o.triggerPrice === "string"
        ? o.triggerPrice
        : typeof o.tp === "string"
          ? o.tp
          : previous?.stopPrice ?? "0",
    origQty: typeof o.q === "string" ? o.q : previous?.origQty ?? "0",
    executedQty: typeof o.actualQty === "string" ? o.actualQty : previous?.executedQty ?? "0",
    avgPrice: typeof o.actualPrice === "string" ? o.actualPrice : previous?.avgPrice ?? "0",
    reduceOnly: typeof o.R === "boolean" ? o.R : previous?.reduceOnly ?? false,
    closePosition: typeof o.cp === "boolean" ? o.cp : previous?.closePosition ?? false,
    time: previous?.time ?? ev.T ?? ev.E ?? Date.now(),
    updateTime: ev.T ?? ev.E ?? Date.now(),
  };
  state.orders.set(order.clientOrderId, order);
  if (order.status !== "NEW" && order.status !== "PARTIALLY_FILLED") {
    state.openOrders.delete(order.clientOrderId);
  }
  state.lastEventTime = Math.max(state.lastEventTime ?? 0, ev.E ?? order.updateTime);
  return order;
}

function buildOrderFromEvent(o: OrderTradeUpdateEvent["o"], prev?: LiveOrder): LiveOrder {
  const cumQty = num(o.z);
  let avgPrice = prev?.avgPrice && prev.avgPrice !== "0" ? prev.avgPrice : "0";
  // A replay or retry can reach this method after the order state was already
  // advanced. Do not apply the same last execution to the weighted average.
  if (prev?.executedQty !== o.z && !isZero(cumQty) && o.l && o.L && !isZero(num(o.l))) {
    const prevQty = prev ? num(prev.executedQty) : num("0");
    const prevAvg = avgPrice !== "0" ? num(avgPrice) : num("0");
    avgPrice = toStr(div(add(mul(prevAvg, prevQty), mul(num(o.L), num(o.l))), cumQty));
  }
  return {
    clientOrderId: o.c,
    exchangeOrderId: o.i,
    kind: "order",
    symbol: o.s,
    side: o.S,
    type: o.o,
    status: o.X,
    price: o.p,
    stopPrice: o.sp ?? "0",
    origQty: o.q,
    executedQty: o.z,
    avgPrice,
    reduceOnly: prev?.reduceOnly ?? false,
    closePosition: prev?.closePosition ?? false,
    time: prev?.time ?? o.T,
    updateTime: o.T,
  };
}

function extractFill(o: OrderTradeUpdateEvent["o"], skipTradeIds: ReadonlySet<string>): LiveFill[] {
  if (!o.l || isZero(num(o.l))) return [];
  const fill: LiveFill = {
    tradeId: fillExecutionKey({ symbol: o.s, tradeId: o.t, exchangeOrderId: o.i, ts: o.T, qty: o.l, price: o.L }),
    ts: o.T,
    exchangeOrderId: o.i,
    clientOrderId: o.c,
    symbol: o.s,
    side: o.S,
    qty: o.l,
    price: o.L,
    realizedPnl: o.rp,
    fee: o.n,
    feeAsset: o.N,
    source: "stream",
  };
  return skipTradeIds.has(fill.tradeId) ? [] : [fill];
}

export function applyAccountEvent(ev: AccountUpdateEvent): boolean {
  let positionAmountChanged = false;
  const usdt = ev.a.B.find((b) => b.a === "USDT");
  if (usdt && state.account) {
    state.account = {
      ...state.account,
      totalWalletBalance: usdt.wb,
      availableBalance: usdt.cw,
      fetchedAt: ev.E,
    };
  } else if (usdt) {
    // No snapshot has arrived yet. ACCOUNT_UPDATE carries no exchange
    // marginBalance, so it is left empty: the DTO layer falls back to
    // wallet + unrealized until the next authoritative REST snapshot.
    state.account = {
      totalWalletBalance: usdt.wb,
      availableBalance: usdt.cw,
      unrealizedProfit: "0",
      marginBalance: "",
      maintenanceMargin: "",
      marginHealthBalance: "",
      marginHealthFetchedAt: 0,
      marginFromExchange: false,
      fetchedAt: ev.E,
    };
  }
  for (const p of ev.a.P) {
    const amt = num(p.pa);
    const prev = state.positions.get(p.s);
    if (isZero(amt)) {
      if (prev) positionAmountChanged = true;
      state.positions.delete(p.s);
      deleteProtectionIntent(p.s);
      continue;
    }
    const absQty = isNegative(amt) ? toStr({ units: -amt.units, scale: amt.scale }) : toStr(amt);
    const side = isNegative(amt) ? "short" : "long";
    const amountChanged = !prev || prev.side !== side || !eq(parseDec(prev.qty), parseDec(absQty));
    if (prev && prev.side !== side) deleteProtectionIntent(p.s);
    if (amountChanged) positionAmountChanged = true;
    // ACCOUNT_UPDATE carries no leverage field, so seed from the last
    // ACCOUNT_CONFIG_UPDATE instead of guessing 1x.
    const leverage = state.symbolLeverage.get(p.s) ?? prev?.leverage ?? "1";
    state.positions.set(p.s, {
      symbol: p.s,
      side,
      qty: absQty,
      entryPrice: p.ep,
      markPrice: prev?.markPrice ?? p.ep,
      // `up` is the PnL at fill time, not a current quote: mark it as a
      // fallback until a fresh mark refreshes the value via applyMarkPrice.
      unrealizedProfit: p.up,
      markPriceSource: "fill-fallback",
      leverage,
      liquidationPrice: amountChanged ? "" : prev?.liquidationPrice ?? "0",
      notional: prev?.notional ?? "",
      riskSnapshotFetchedAt: amountChanged ? 0 : prev?.riskSnapshotFetchedAt ?? 0,
      updatedAt: ev.E,
    });
  }
  // ACCOUNT_UPDATE does not carry aggregate margin fields. Rebuild the
  // available account values from its wallet/cross-wallet fields and the
  // currently known position P&L so the dashboard never retains old values.
  if (state.account) {
    let unrealized = 0;
    for (const position of state.positions.values()) unrealized += Number(position.unrealizedProfit) || 0;
    const wallet = Number(state.account.totalWalletBalance);
    state.account = {
      ...state.account,
      unrealizedProfit: String(unrealized),
      // The recomputed value is a local estimate, not the exchange's figure:
      // downgrade the provenance so the DTO reports the fallback source.
      marginBalance: Number.isFinite(wallet) ? String(wallet + unrealized) : state.account.marginBalance,
      marginFromExchange: false,
      fetchedAt: ev.E,
    };
  }
  state.lastEventTime = Math.max(state.lastEventTime ?? 0, ev.E);
  return positionAmountChanged;
}
