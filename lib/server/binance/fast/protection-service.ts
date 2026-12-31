import "server-only";

import crypto from "node:crypto";

import type { EnvConfig } from "../../env/config";
import type { PersistenceProfile } from "../../profile/context";
import { log } from "../../log/logger";
import type { SymbolConstraints } from "../filters";
import {
  applyAuthoritativeAlgoOrders,
  applyAuthoritativePosition,
  beginAuthoritativeRead,
  liveState,
  markOrderCanceledLocally,
  rememberAlgoOrder,
} from "../state";
import type { BinanceAlgoOrder } from "../types";
import {
  describeFastError,
  fastErrorCode,
  isClockSkewError,
  isFastTimeout,
  type FastOrderOutcome,
} from "./order-service";
import { isZero, parseDec, roundDownToStep, toStr, div, add, isNegative } from "../decimal";

export interface FastAlgoResult {
  algoId?: number;
  clientAlgoId?: string;
  algoStatus?: string;
  orderType?: string;
  type?: string;
  symbol?: string;
  side?: "BUY" | "SELL";
  triggerPrice?: string;
  stopPrice?: string;
  closePosition?: boolean;
  reduceOnly?: boolean;
  quantity?: string;
  price?: string;
  createTime?: number;
  updateTime?: number;
  time?: number;
}

export interface FastAlgoTransport {
  submitNewAlgoOrder(params: Record<string, unknown>): Promise<FastAlgoResult>;
  cancelAlgoOrder(params: Record<string, unknown>): Promise<unknown>;
  getOpenAlgoOrders?(params?: { symbol?: string }): Promise<FastAlgoResult[]>;
  getAlgoOrder?(params: Record<string, unknown>): Promise<FastAlgoResult>;
  getPositionsV3?(params?: { symbol?: string }): Promise<Array<{ symbol: string; positionAmt: string }>>;
}

export interface FastProtectLegResult {
  ok: boolean;
  clientOrderId: string;
  status?: string;
  price?: string;
  algoId?: number;
  error?: string;
}

export interface FastProtectResult {
  ok: boolean;
  tp?: FastProtectLegResult;
  sl?: FastProtectLegResult;
  error?: string;
}

export interface FastRemoveResult {
  ok: boolean;
  canceled?: number;
  error?: string;
}

export interface FastSweepResult {
  ok: boolean;
  canceled: number;
  error?: string;
}
export interface FastResizeResult {
  ok: boolean;
  resized: string[];
  error?: string;
}

type Leg = "tp" | "sl";

const ALGO_TYPE: Record<Leg, "TAKE_PROFIT_MARKET" | "STOP_MARKET"> = {
  tp: "TAKE_PROFIT_MARKET",
  sl: "STOP_MARKET",
};

const UNKNOWN_ORDER_CODE = -2013;

function rowsOrEmpty(rows: unknown): Array<{ symbol: string; positionAmt: string }> {
  return Array.isArray(rows) ? (rows as Array<{ symbol: string; positionAmt: string }>) : [];
}

export interface FastProtectionDeps {
  cfg: EnvConfig;
  profile: PersistenceProfile;
  transport: FastAlgoTransport;
  getConstraints?: (symbol: string) => SymbolConstraints | null;
  now?: () => number;
  newClientAlgoId?: () => string;
  /** Delay used between eventual-consistency retries. Tests inject a no-op. */
  sleep?: (ms: number) => Promise<void>;
  /** Called after every acknowledged protect/resize/remove action so the
   *  manager schedules one authoritative REST read. */
  onAck?: (symbol: string, reason: "protect" | "resize" | "remove" | "sweep") => void;
  /** Resyncs the clock after a fast-channel -1021; the caller retries once. */
  onClockSkew?: () => Promise<void>;
}

function alignToTick(raw: string, constraints: SymbolConstraints | null): string {
  if (!constraints) return raw;
  try {
    if (isZero(constraints.tickSize)) return raw;
    const value = parseDec(raw);
    if (isNegative(value) || isZero(value)) return raw;
    const halfTick = div(constraints.tickSize, parseDec("2"));
    return toStr(roundDownToStep(add(value, halfTick), constraints.tickSize));
  } catch {
    return raw;
  }
}

function priceSideError(
  side: "long" | "short",
  leg: Leg,
  trigger: number,
  mark: number,
): string | null {
  if (!Number.isFinite(trigger) || trigger <= 0) return "Trigger price must be positive";
  if (!Number.isFinite(mark) || mark <= 0) return null;
  const above = trigger > mark;
  const below = trigger < mark;
  const ok = leg === "tp" ? (side === "long" ? above : below) : (side === "long" ? below : above);
  if (ok) return null;
  return leg === "tp"
    ? "Take profit must be on the profit side of the current price"
    : "Stop loss must be on the loss side of the current price";
}

function samePrice(a: string | undefined, b: string): boolean {
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= Math.max(1e-9, Math.abs(y) * 1e-12);
}

function toAlgoOrder(
  res: FastAlgoResult,
  leg: Leg,
  symbol: string,
  closeSide: "BUY" | "SELL",
  trigger: string,
  clientAlgoId: string,
  qty: string,
  now: number,
): BinanceAlgoOrder {
  const updateTime = res.updateTime ?? res.time ?? now;
  const type = (res.orderType ?? res.type ?? ALGO_TYPE[leg]) as BinanceAlgoOrder["orderType"];
  return {
    algoId: res.algoId ?? 0,
    clientAlgoId: res.clientAlgoId ?? clientAlgoId,
    algoType: "CONDITIONAL",
    orderType: type,
    symbol: res.symbol ?? symbol,
    side: res.side ?? closeSide,
    algoStatus: res.algoStatus ?? "NEW",
    triggerPrice: res.triggerPrice ?? res.stopPrice ?? trigger,
    price: res.price ?? "0",
    quantity: res.quantity ?? qty,
    closePosition: res.closePosition ?? false,
    reduceOnly: res.reduceOnly ?? true,
    createTime: res.createTime ?? updateTime,
    updateTime,
  };
}

/**
 * Fast TP/SL over Binance USDⓈ-M conditional (algo) orders.
 *
 * Modify/drag rule: place the NEW order first, wait for its ack, then cancel
 * the OLD one, so the position is never unprotected. A rejected new order
 * leaves the old order in place. Checks that depend on exchange listings retry
 * briefly to tolerate eventual consistency.
 */
export class FastProtectionService {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: FastProtectionDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newClientAlgoId ?? (() => `x-AmC1cKnh${crypto.randomUUID().slice(0, 24)}`);
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private isProtective(o: { closePosition?: boolean; kind?: string; type?: string }): boolean {
    return o.kind === "algo" || (o.closePosition === true && (o.type === "TAKE_PROFIT_MARKET" || o.type === "STOP_MARKET"));
  }

  private cachedLegOrders(symbol: string, closeSide: "BUY" | "SELL", leg: Leg): Array<{ clientOrderId: string; stopPrice: string; status: string; kind?: string; origQty?: string; closePosition?: boolean; reduceOnly?: boolean }> {
    const out: Array<{ clientOrderId: string; stopPrice: string; status: string; kind?: string; origQty?: string; closePosition?: boolean; reduceOnly?: boolean }> = [];
    for (const o of liveState().openOrders.values()) {
      if (o.symbol !== symbol || o.side !== closeSide) continue;
      if (o.type !== ALGO_TYPE[leg]) continue;
      if (!this.isProtective(o)) continue;
      out.push({ clientOrderId: o.clientOrderId, stopPrice: o.stopPrice, status: o.status, kind: o.kind, origQty: o.origQty, closePosition: o.closePosition, reduceOnly: o.reduceOnly });
    }
    return out;
  }

  /**
   * Fresh exchange position read right before acting. Applies the result as
   * authoritative state. Returns the signed exchange amount (0 = flat), or
   * null when the read is not available/failed (caller falls back to cache).
   */
  private async readFreshPosition(symbol: string): Promise<number | null> {
    const getPositions = this.deps.transport.getPositionsV3;
    if (!getPositions) return null;
    const readSeq = beginAuthoritativeRead();
    try {
      const rows = await getPositions.call(this.deps.transport, { symbol });
      if (!Array.isArray(rows)) return null;
      const row = rows.find((r) => r.symbol === symbol);
      const amt = row ? Number(row.positionAmt) : 0;
      if (!Number.isFinite(amt)) return null;
      applyAuthoritativePosition(symbol, amt, readSeq, this.now());
      return amt;
    } catch {
      return null;
    }
  }

  private hasAnyProtective(symbol: string): boolean {
    for (const o of liveState().openOrders.values()) {
      if (o.symbol === symbol && this.isProtective(o)) return true;
    }
    return false;
  }

  /** Flat on the exchange: cancel leftover protective legs, place nothing. */
  private async cancelLegsForSymbol(symbol: string): Promise<void> {
    const targets: Array<{ clientOrderId: string; kind: string }> = [];
    for (const o of liveState().openOrders.values()) {
      if (o.symbol !== symbol || !this.isProtective(o)) continue;
      targets.push({ clientOrderId: o.clientOrderId, kind: o.kind });
    }
    for (const t of targets) {
      const res = t.kind === "algo" ? await this.cancelAlgoWithRetry(t.clientOrderId) : await this.cancelLegacy(t.clientOrderId);
      if (res.ok) markOrderCanceledLocally(t.clientOrderId);
    }
    if (targets.length > 0) this.deps.onAck?.(symbol, "sweep");
  }

  private async lookupAlgo(clientAlgoId: string): Promise<FastAlgoResult | null> {
    if (!this.deps.transport.getAlgoOrder) return null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const found = await this.deps.transport.getAlgoOrder({ clientAlgoId });
        if (found && (found.algoId != null || found.clientAlgoId)) return found;
      } catch (err) {
        if (String(fastErrorCode(err)) === String(UNKNOWN_ORDER_CODE)) return null;
        if (!isFastTimeout(err)) throw err;
      }
      if (attempt < 2) await this.sleep(120);
    }
    return null;
  }

  private async submitAlgo(params: Record<string, unknown>, clientAlgoId: string): Promise<FastAlgoResult> {
    try {
      return await this.deps.transport.submitNewAlgoOrder(params);
    } catch (err) {
      if (isClockSkewError(err) && this.deps.onClockSkew) {
        // Rejected before placement: safe to resync the clock and retry once.
        await this.deps.onClockSkew();
        try {
          return await this.deps.transport.submitNewAlgoOrder(params);
        } catch (retryErr) {
          if (!isFastTimeout(retryErr)) throw retryErr;
          err = retryErr;
        }
      }
      if (!isFastTimeout(err)) throw err;
      log.warn("fast algo order timeout; looking up by clientAlgoId", { clientAlgoId });
      const found = await this.lookupAlgo(clientAlgoId);
      if (found) return found;
      try {
        return await this.deps.transport.submitNewAlgoOrder(params);
      } catch (retryErr) {
        if (!isFastTimeout(retryErr)) throw retryErr;
        const again = await this.lookupAlgo(clientAlgoId).catch(() => null);
        if (again) return again;
        throw new Error(`Algo order outcome unknown after timeout: ${describeFastError(retryErr)}`);
      }
    }
  }

  /** Checks exchange open algo orders, retrying briefly for eventual consistency. */
  async waitForAlgoListed(symbol: string, clientAlgoId: string, present: boolean, attempts = 4): Promise<boolean> {
    if (!this.deps.transport.getOpenAlgoOrders) return true;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const rows = await this.deps.transport.getOpenAlgoOrders({ symbol });
        const found = Array.isArray(rows) && rows.some((r) => (r.clientAlgoId ?? "") === clientAlgoId);
        if (found === present) return true;
      } catch {
        // Retry on transient read errors.
      }
      if (attempt < attempts - 1) await this.sleep(120);
    }
    return false;
  }

  private async cancelAlgoWithRetry(clientAlgoId: string): Promise<FastOrderOutcome> {
    let lastErr: unknown = null;
    let resynced = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await this.deps.transport.cancelAlgoOrder({ clientAlgoId });
        return { ok: true, clientOrderId: clientAlgoId, status: "CANCELED" };
      } catch (err) {
        lastErr = err;
        if (isClockSkewError(err) && this.deps.onClockSkew && !resynced) {
          resynced = true;
          await this.deps.onClockSkew();
          continue;
        }
        // Already gone counts as canceled.
        if (String(fastErrorCode(err)) === String(UNKNOWN_ORDER_CODE)) return { ok: true, clientOrderId: clientAlgoId, status: "CANCELED" };
        if (!isFastTimeout(err) && fastErrorCode(err) != null && attempt > 0) break;
        await this.sleep(100);
      }
    }
    return { ok: false, clientOrderId: clientAlgoId, error: describeFastError(lastErr) };
  }

  private async placeLeg(
    symbol: string,
    closeSide: "BUY" | "SELL",
    posSide: "long" | "short",
    leg: Leg,
    trigger: string,
    mark: number,
    qty: string,
    forceReplace = false,
  ): Promise<FastProtectLegResult> {
    const sideError = priceSideError(posSide, leg, Number(trigger), mark);
    if (sideError) return { ok: false, clientOrderId: "", error: sideError };

    const existing = this.cachedLegOrders(symbol, closeSide, leg);
    const same = existing.find((o) => samePrice(o.stopPrice, trigger));
    if (same && !forceReplace) {
      return { ok: true, clientOrderId: same.clientOrderId, status: same.status, price: trigger };
    }

    const clientOrderId = this.newId();
    const type = ALGO_TYPE[leg];
    // Reduce-only with an explicit quantity (not closePosition): Binance rejects a
    // second closePosition TP/SL in the same direction (-4130), which would make
    // the new-first-then-cancel-old modify rule impossible. Reduce-only legs can
    // coexist, so the position is never unprotected during a modify.
    const params: Record<string, unknown> = {
      algoType: "CONDITIONAL",
      symbol,
      side: closeSide,
      type,
      quantity: qty,
      reduceOnly: "true",
      triggerPrice: trigger,
      workingType: "CONTRACT_PRICE",
      clientAlgoId: clientOrderId,
    };
    let ack: FastAlgoResult;
    try {
      ack = await this.submitAlgo(params, clientOrderId);
    } catch (err) {
      // New order rejected: the old order stays untouched.
      return { ok: false, clientOrderId, error: describeFastError(err) };
    }
    const order = toAlgoOrder(ack, leg, symbol, closeSide, trigger, clientOrderId, qty, this.now());
    rememberAlgoOrder(order);

    // New order is acknowledged: now cancel the old order(s) for this leg.
    const cancelErrors: string[] = [];
    for (const old of existing) {
      if (old.clientOrderId === clientOrderId) continue;
      const canceled = old.kind === "algo"
        ? await this.cancelAlgoWithRetry(old.clientOrderId)
        : await this.cancelLegacy(old.clientOrderId);
      if (canceled.ok) markOrderCanceledLocally(old.clientOrderId);
      else cancelErrors.push(`${old.clientOrderId}: ${canceled.error ?? "cancel failed"}`);
    }
    return {
      ok: true,
      clientOrderId: order.clientAlgoId,
      status: order.algoStatus,
      price: trigger,
      algoId: order.algoId,
      ...(cancelErrors.length > 0 ? { error: `New ${type} placed, but old order cancel failed: ${cancelErrors.join("; ")}` } : {}),
    };
  }

  private async cancelLegacy(clientOrderId: string): Promise<FastOrderOutcome> {
    // Legacy closePosition orders live on the normal order endpoint.
    const transport = this.deps.transport as unknown as { cancelOrder?: (p: Record<string, unknown>) => Promise<unknown> };
    if (!transport.cancelOrder) return { ok: true, clientOrderId, status: "CANCELED" };
    const symbol = liveState().orders.get(clientOrderId)?.symbol;
    try {
      await transport.cancelOrder({ origClientOrderId: clientOrderId, symbol });
      return { ok: true, clientOrderId, status: "CANCELED" };
    } catch (err) {
      if (isClockSkewError(err) && this.deps.onClockSkew) {
        await this.deps.onClockSkew();
        try {
          await transport.cancelOrder({ origClientOrderId: clientOrderId, symbol });
          return { ok: true, clientOrderId, status: "CANCELED" };
        } catch (retryErr) {
          if (String(fastErrorCode(retryErr)) === String(UNKNOWN_ORDER_CODE)) return { ok: true, clientOrderId, status: "CANCELED" };
          return { ok: false, clientOrderId, error: describeFastError(retryErr) };
        }
      }
      if (String(fastErrorCode(err)) === String(UNKNOWN_ORDER_CODE)) return { ok: true, clientOrderId, status: "CANCELED" };
      return { ok: false, clientOrderId, error: describeFastError(err) };
    }
  }

  /** Places/updates TP and/or SL. Legs are independent: one failure keeps the other. */
  async protect(symbol: string, input: { tpPrice?: string; slPrice?: string }): Promise<FastProtectResult> {
    // Fresh exchange read right before acting: the cached position may lag.
    // A flat exchange position cancels leftover stops instead of placing new ones.
    const freshAmt = await this.readFreshPosition(symbol);
    const pos = liveState().positions.get(symbol);
    if (!pos || Number(pos.qty) === 0) {
      if (freshAmt === 0) await this.cancelLegsForSymbol(symbol);
      const error = `No open position for ${symbol}`;
      return {
        ok: false,
        error,
        ...(input.tpPrice ? { tp: { ok: false, clientOrderId: "", error } } : {}),
        ...(input.slPrice ? { sl: { ok: false, clientOrderId: "", error } } : {}),
      };
    }
    const closeSide: "BUY" | "SELL" = pos.side === "long" ? "SELL" : "BUY";
    const constraints = this.deps.getConstraints?.(symbol) ?? null;
    const mark = Number(pos.markPrice) > 0 ? Number(pos.markPrice) : Number(pos.entryPrice);
    const rawQty = toStr(parseDec(pos.qty));
    let qty = rawQty.startsWith("-") ? rawQty.slice(1) : rawQty;
    if (constraints && !isZero(constraints.stepSize)) {
      try {
        qty = toStr(roundDownToStep(parseDec(qty), constraints.stepSize));
      } catch {
        // Keep the raw quantity; validation rejects it if invalid.
      }
    }
    if (!qty || isZero(parseDec(qty))) {
      const error = `No open quantity for ${symbol}`;
      return { ok: false, error, ...(input.tpPrice ? { tp: { ok: false, clientOrderId: "", error } } : {}), ...(input.slPrice ? { sl: { ok: false, clientOrderId: "", error } } : {}) };
    }
    const legs: Array<[Leg, string | undefined]> = [
      ["tp", input.tpPrice != null ? alignToTick(input.tpPrice, constraints) : undefined],
      ["sl", input.slPrice != null ? alignToTick(input.slPrice, constraints) : undefined],
    ];
    const results = await Promise.all(
      legs.map(async ([leg, trigger]) => {
        if (trigger === undefined) return null;
        return this.placeLeg(symbol, closeSide, pos.side, leg, trigger, mark, qty);
      }),
    );
    const out: FastProtectResult = { ok: true };
    if (input.tpPrice) {
      out.tp = results[0] ?? { ok: false, clientOrderId: "", error: "TP not sent" };
      if (!out.tp.ok) out.ok = false;
    }
    if (input.slPrice) {
      out.sl = results[1] ?? { ok: false, clientOrderId: "", error: "SL not sent" };
      if (!out.sl.ok) out.ok = false;
    }
    if (!out.ok) out.error = out.tp?.error ?? out.sl?.error ?? "Protective order rejected";
    this.deps.onAck?.(symbol, "protect");
    return out;
  }

  private readonly resizeQueues = new Map<string, { running: boolean; again: boolean }>();
  private sweepPromise: Promise<FastSweepResult> | null = null;
  private sweepAgain = false;

  /**
   * Stops follow the position size. When an open TP/SL leg has a different
   * quantity than the position (scale-in, partial close, partial fill), place
   * a new leg for the full new size first, then cancel the old one(s). The
   * position is never uncovered and never over-covered.
   */
  resizePosition(symbol: string): Promise<FastResizeResult> {
    const state = this.resizeQueues.get(symbol) ?? { running: false, again: false };
    this.resizeQueues.set(symbol, state);
    if (state.running) {
      state.again = true;
      return Promise.resolve({ ok: true, resized: [] });
    }
    state.running = true;
    return (async () => {
      const resized: string[] = [];
      const errors: string[] = [];
      try {
        do {
          state.again = false;
          const constraints = this.deps.getConstraints?.(symbol) ?? null;
          const localPos = liveState().positions.get(symbol);
          const aligned = (q: string): string => {
            const raw = toStr(parseDec(q));
            const bare = raw.startsWith("-") ? raw.slice(1) : raw;
            if (constraints && !isZero(constraints.stepSize)) {
              try {
                return toStr(roundDownToStep(parseDec(bare), constraints.stepSize));
              } catch {
                // Keep the raw quantity; the exchange validates it.
              }
            }
            return bare;
          };
          // Cheap local check first: no cached leg differs from the local
          // position -> nothing to do, no REST call.
          let localNeedsWork = false;
          if (localPos && Number(localPos.qty) > 0) {
            const closeSide: "BUY" | "SELL" = localPos.side === "long" ? "SELL" : "BUY";
            const localQty = aligned(localPos.qty);
            for (const leg of ["tp", "sl"] as const) {
              const existing = this.cachedLegOrders(symbol, closeSide, leg);
              if (existing.length === 0) continue;
              if (existing.length > 1 || existing.some((o) => o.kind !== "algo" || o.closePosition === true || !samePrice(o.origQty, localQty))) {
                localNeedsWork = true;
              }
            }
          } else {
            localNeedsWork = this.hasAnyProtective(symbol);
          }
          if (!localNeedsWork) break;
          // Fresh exchange read right before acting: the cached quantity may
          // lag the exchange. A flat exchange position cancels leftover stops.
          const freshAmt = await this.readFreshPosition(symbol);
          const pos = liveState().positions.get(symbol);
          if (!pos || Number(pos.qty) === 0) {
            if (freshAmt === 0) await this.cancelLegsForSymbol(symbol);
            break;
          }
          const closeSide: "BUY" | "SELL" = pos.side === "long" ? "SELL" : "BUY";
          const qty = aligned(pos.qty);
          const mark = Number(pos.markPrice) > 0 ? Number(pos.markPrice) : Number(pos.entryPrice);
          let acted = false;
          for (const leg of ["tp", "sl"] as const) {
            const existing = this.cachedLegOrders(symbol, closeSide, leg);
            if (existing.length === 0) continue;
            const needsResize = existing.length > 1 || existing.some((o) => o.kind !== "algo" || o.closePosition === true || !samePrice(o.origQty, qty));
            if (!needsResize) continue;
            const trigger = existing[0].stopPrice;
            const result = await this.placeLeg(symbol, closeSide, pos.side, leg, trigger, mark, qty, true);
            if (result.ok) {
              resized.push(`${leg}:${qty}`);
              acted = true;
            } else {
              errors.push(`${leg}: ${result.error ?? "resize failed"}`);
            }
          }
          if (acted) this.deps.onAck?.(symbol, "resize");
        } while (state.again);
      } finally {
        state.running = false;
        if (!state.again) this.resizeQueues.delete(symbol);
      }
      return { ok: errors.length === 0, resized, ...(errors.length > 0 ? { error: errors.join("; ") } : {}) };
    })();
  }

  /**
   * Cancels reduce-only / closePosition algo orders on symbols that have no
   * position on the exchange. Runs on connect, reconnect, after closes, after
   * trigger events and on a short interval as a safety net.
   */
  sweepOrphans(symbols?: string[]): Promise<FastSweepResult> {
    if (this.sweepPromise) {
      this.sweepAgain = true;
      return this.sweepPromise;
    }
    this.sweepPromise = (async (): Promise<FastSweepResult> => {
      const transport = this.deps.transport;
      if (!transport.getPositionsV3 || !transport.getOpenAlgoOrders) return { ok: true, canceled: 0 };
      let canceled = 0;
      try {
        const readSeq = beginAuthoritativeRead();
        const positions = await transport.getPositionsV3();
        // The fresh exchange position list is authoritative: apply it with
        // the read's start sequence (newer stream updates stay).
        const seen = new Set<string>();
        for (const p of rowsOrEmpty(positions)) {
          seen.add(p.symbol);
          applyAuthoritativePosition(p.symbol, Number(p.positionAmt) || 0, readSeq, this.now());
        }
        for (const symbol of [...liveState().positions.keys()]) {
          if (!seen.has(symbol)) applyAuthoritativePosition(symbol, 0, readSeq, this.now());
        }
        const openAmount = new Map(
          positions.filter((p) => Number(p.positionAmt) !== 0).map((p) => [p.symbol, Number(p.positionAmt)] as const),
        );
        const rows = await transport.getOpenAlgoOrders({});
        // This full open-algo read is authoritative: keep local algo legs in
        // step with it (a stale single-symbol refresh can never wipe them).
        const rowsBySymbol = new Map<string, FastAlgoResult[]>();
        for (const row of rowsOrEmpty(rows)) {
          if (!row.symbol) continue;
          const list = rowsBySymbol.get(row.symbol) ?? [];
          list.push(row);
          rowsBySymbol.set(row.symbol, list);
        }
        for (const symbol of new Set([...openAmount.keys(), ...rowsBySymbol.keys()])) {
          applyAuthoritativeAlgoOrders(
            symbol,
            (rowsBySymbol.get(symbol) ?? []) as unknown as BinanceAlgoOrder[],
            readSeq,
            this.now(),
          );
        }
        const filter = symbols && symbols.length > 0 ? new Set(symbols) : null;
        for (const row of rows) {
          const symbol = row.symbol ?? "";
          const id = row.clientAlgoId ?? "";
          if (!symbol || !id) continue;
          if (filter && !filter.has(symbol)) continue;
          if (row.closePosition !== true && row.reduceOnly !== true) continue;
          const amt = openAmount.get(symbol);
          if (amt != null) {
            // The symbol has a position: keep only legs on the closing side.
            // A reduce-only leg on the SAME side as the position cannot close
            // it (leftover from an opposite/flipped position) -> orphan.
            const closeSide = amt > 0 ? "SELL" : "BUY";
            if (!row.side || row.side === closeSide) continue;
          }
          try {
            await transport.cancelAlgoOrder({ clientAlgoId: id });
            markOrderCanceledLocally(id);
            canceled += 1;
          } catch (err) {
            const code = String(fastErrorCode(err) ?? "");
            const msg = describeFastError(err);
            if (code === String(UNKNOWN_ORDER_CODE) || /unknown order|not found|does not exist/i.test(msg)) {
              markOrderCanceledLocally(id);
            } else {
              log.warn("orphan algo cancel failed", { symbol, clientAlgoId: id, error: msg });
            }
          }
        }
        if (canceled > 0) this.deps.onAck?.(symbols?.[0] ?? "", "sweep");
        return { ok: true, canceled };
      } catch (err) {
        return { ok: false, canceled, error: describeFastError(err) };
      }
    })();
    return this.sweepPromise.finally(() => {
      this.sweepPromise = null;
      if (this.sweepAgain) {
        this.sweepAgain = false;
        void this.sweepOrphans(symbols);
      }
    });
  }

  /** Cancels all protective orders for a symbol and confirms they are gone. */
  async remove(symbol: string): Promise<FastRemoveResult> {
    const targets: Array<{ clientOrderId: string; kind: string }> = [];
    for (const o of liveState().openOrders.values()) {
      if (o.symbol !== symbol) continue;
      if (!this.isProtective(o)) continue;
      targets.push({ clientOrderId: o.clientOrderId, kind: o.kind });
    }
    const errors: string[] = [];
    let canceled = 0;
    for (const t of targets) {
      const res = t.kind === "algo" ? await this.cancelAlgoWithRetry(t.clientOrderId) : await this.cancelLegacy(t.clientOrderId);
      if (res.ok) {
        markOrderCanceledLocally(t.clientOrderId);
        canceled += 1;
      } else {
        errors.push(`${t.clientOrderId}: ${res.error ?? "cancel failed"}`);
      }
    }
    for (const t of targets) {
      const gone = await this.waitForAlgoListed(symbol, t.clientOrderId, false);
      if (!gone) errors.push(`${t.clientOrderId}: still listed as open on the exchange`);
    }
    this.deps.onAck?.(symbol, "remove");
    if (errors.length > 0) return { ok: false, canceled, error: `Protection removal incomplete: ${errors.join("; ")}` };
    return { ok: true, canceled };
  }
}
