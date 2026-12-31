import "server-only";

import crypto from "node:crypto";

import type { EnvConfig } from "../../env/config";
import type { PersistenceProfile } from "../../profile/context";
import { log } from "../../log/logger";
import { validateAgainstConstraints, validateMarketQty, type SymbolConstraints } from "../filters";
import { dailyPnlSinceUtcMidnight } from "../risk";
import {
  applyAuthoritativePosition,
  applyFastFill,
  beginAuthoritativeRead,
  liveState,
  markOrderCanceledLocally,
  openPositionCount,
  rememberOrder,
} from "../state";
import type { BinanceOrder } from "../types";

/** Minimal transport surface used by the fast order path (USDMClient satisfies it). */
/** Demo Trading (testnet) profile only: never true for a live profile. */
export function isDemoProfile(cfg: EnvConfig): boolean {
  if (cfg.env !== "testnet") return false;
  const id = cfg.activeProfileId ?? cfg.defaultProfile;
  const profile = id ? cfg.profiles[id] : undefined;
  if (!profile || profile.environment !== "testnet") return false;
  try {
    return new URL(profile.restEndpoint).hostname.toLowerCase() === "demo-fapi.binance.com";
  } catch {
    return false;
  }
}

export interface FastOrderTransport {
  submitNewOrder(params: Record<string, unknown>): Promise<FastNewOrderResult>;
  cancelOrder(params: Record<string, unknown>): Promise<FastCancelResult>;
  getOrder(params: Record<string, unknown>): Promise<FastOrderLookup>;
  cancelAlgoOrder?(params: Record<string, unknown>): Promise<unknown>;
  getPositionsV3?(params?: Record<string, unknown>): Promise<Array<{ symbol: string; positionAmt: string }>>;
}

export interface FastNewOrderResult {
  orderId: number;
  clientOrderId: string;
  symbol?: string;
  side?: string;
  type?: string;
  status?: string;
  price?: string;
  stopPrice?: string;
  origQty?: string;
  executedQty?: string;
  avgPrice?: string;
  reduceOnly?: boolean;
  closePosition?: boolean;
  time?: number;
  updateTime?: number;
}

export interface FastCancelResult extends FastNewOrderResult {
  status?: string;
}

export interface FastOrderLookup extends FastNewOrderResult {
  time?: number;
}

export interface FastOrderInput {
  symbol: string;
  side: "BUY" | "SELL";
  type: "MARKET" | "LIMIT" | "STOP_MARKET";
  qty?: string;
  price?: string;
  stopPrice?: string;
  reduceOnly?: boolean;
  clientOrderId: string;
}

export interface FastOrderOutcome {
  ok: boolean;
  clientOrderId: string;
  status?: string;
  exchangeOrderId?: number | null;
  error?: string;
  duplicate?: boolean;
  /** Number of protective stops cancelled after a confirmed close. */
  stopsCanceled?: number;
  stopCancelErrors?: string[];
}

export interface FastOrderServiceDeps {
  cfg: EnvConfig;
  transport: FastOrderTransport;
  profile: PersistenceProfile;
  getConstraints?: (symbol: string) => SymbolConstraints | null;
  /** Cached-only reference price (position mark or price cache); never fetches. */
  getCachedPrice?: (symbol: string) => string | null;
  now?: () => number;
  newClientOrderId?: () => string;
  /** Called after a fill changes the cached position so stops can follow size. */
  onPositionChanged?: (symbol: string) => void;
  /** Called on every acknowledged place/cancel/close so the manager schedules
   *  one authoritative REST position/open-orders read. */
  onAck?: (symbol: string, reason: "place" | "cancel" | "close") => void;
  /** Resyncs the clock after a fast-channel -1021; the caller retries once. */
  onClockSkew?: () => Promise<void>;
}

/** Binance -1021: the signed timestamp was outside recvWindow (clock skew). */
export function isClockSkewError(err: unknown): boolean {
  return String(fastErrorCode(err) ?? "") === "-1021";
}

const UNKNOWN_ORDER_CODE = -2013;
const DUPLICATE_ORDER_CODES = new Set([-4015, -4116]);
const STOP_TYPES = new Set(["STOP_MARKET", "TAKE_PROFIT_MARKET", "STOP", "TAKE_PROFIT"]);

/** Binance connector rejects with plain objects {code, message} or axios errors. */
export function isFastTimeout(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown; name?: unknown };
  if (e.code === "ECONNABORTED" || e.code === "ETIMEDOUT") return true;
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  return typeof e.message === "string" && /timeout|timed out/i.test(e.message);
}

export function fastErrorCode(err: unknown): number | string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { code?: unknown; body?: { code?: unknown } };
  const code = e.code ?? e.body?.code;
  return typeof code === "number" || typeof code === "string" ? code : null;
}

/** Always shows the Binance code and message when the exchange gave one. */
export function describeFastError(err: unknown): string {
  if (typeof err === "string") return err;
  if (!err || typeof err !== "object") return String(err);
  const e = err as { code?: unknown; message?: unknown; msg?: unknown; body?: { code?: unknown; msg?: unknown } };
  const code = e.code ?? e.body?.code;
  const msg = e.message ?? e.msg ?? e.body?.msg;
  if (code != null && msg != null) return `Binance [${String(code)}] ${String(msg)}`;
  if (msg != null) return String(msg);
  if (isFastTimeout(err)) return "Binance request timed out";
  return "Binance request failed";
}

function toBinanceOrder(res: FastNewOrderResult, input: FastOrderInput, now: number): BinanceOrder {
  const updateTime = res.updateTime ?? res.time ?? now;
  const orderId = res.orderId;
  const clientOrderId = res.clientOrderId ?? input.clientOrderId;
  const symbol = res.symbol ?? input.symbol;
  const side = (res.side ?? input.side) as "BUY" | "SELL";
  const type = res.type ?? input.type;
  return {
    orderId,
    clientOrderId,
    symbol,
    side,
    type,
    status: res.status ?? "NEW",
    price: res.price ?? input.price ?? "0",
    stopPrice: res.stopPrice ?? input.stopPrice ?? "0",
    origQty: res.origQty ?? input.qty ?? "0",
    executedQty: res.executedQty ?? "0",
    avgPrice: res.avgPrice ?? "0",
    reduceOnly: res.reduceOnly ?? input.reduceOnly ?? false,
    closePosition: res.closePosition ?? false,
    time: res.time ?? updateTime,
    updateTime,
  };
}

/**
 * Fast order entry: place, cancel and close over the kept-alive connector
 * connection. Cached state only (no ticker/account/positionRisk reads).
 * Every order carries a clientOrderId; a timeout looks the order up by
 * clientOrderId before a same-id retry, so an order is never placed twice.
 */
export class FastOrderService {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: FastOrderServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    // Prefix required by the Binance connector (x-<v3 key>); keeps its custom
    // order-id warning off while staying within Binance's 36-char limit.
    this.newId = deps.newClientOrderId ?? (() => `x-AmC1cKnh${crypto.randomUUID().slice(0, 24)}`);
  }

  private cachedPrice(symbol: string): string | null {
    const fromDeps = this.deps.getCachedPrice?.(symbol);
    if (fromDeps && Number(fromDeps) > 0) return fromDeps;
    const pos = liveState().positions.get(symbol);
    if (pos && Number(pos.markPrice) > 0) return pos.markPrice;
    if (pos && Number(pos.entryPrice) > 0) return pos.entryPrice;
    return null;
  }

  /** Minimal risk checks from cfg.risk. Reduce-only orders are risk-exempt. */
  private riskErrors(input: FastOrderInput, referencePrice: string | null): string[] {
    if (input.reduceOnly) return [];
    const errors: string[] = [];
    const risk = this.deps.cfg.risk;
    const qty = Number(input.qty ?? "0");
    const priceStr = input.type === "LIMIT" ? input.price : input.type === "STOP_MARKET" ? input.stopPrice : referencePrice ?? undefined;
    if (!priceStr || !Number.isFinite(Number(priceStr)) || Number(priceStr) <= 0) {
      // Fail closed: never skip the notional cap because a price is missing.
      errors.push("RISK_REFERENCE_PRICE_UNAVAILABLE: no reference price for the order notional check");
    } else if (Number.isFinite(qty) && qty > 0) {
      const notional = qty * Number(priceStr);
      if (Number.isFinite(notional) && notional > risk.maxOrderNotionalUsd) {
        errors.push(
          `RISK_MAX_ORDER_NOTIONAL: order notional ${notional.toFixed(2)} USD exceeds max ${risk.maxOrderNotionalUsd} USD`,
        );
      }
    }
    const state = liveState();
    const hasPosition = (state.positions.get(input.symbol)?.qty ?? "0") !== "0" && Number(state.positions.get(input.symbol)?.qty ?? 0) !== 0;
    if (!input.reduceOnly && !hasPosition && openPositionCount() >= risk.maxOpenPositions) {
      errors.push(`RISK_MAX_OPEN_POSITIONS: open position cap reached (${risk.maxOpenPositions})`);
    }
    try {
      const daily = dailyPnlSinceUtcMidnight(this.now(), this.deps.profile);
      const balance = state.account ? Number(state.account.totalWalletBalance) : 0;
      if (daily.commissionPricesMissing.length > 0) {
        errors.push("DAILY_LOSS_DATA_UNAVAILABLE: commission asset has no fresh USD price");
      } else if (Number.isFinite(balance) && balance > 0) {
        const limit = (balance * risk.dailyLossPct) / 100;
        if (daily.netUsd <= -limit) {
          errors.push(
            `DAILY_LOSS_STOP: today's net result ${daily.netUsd.toFixed(2)} USD is beyond the -${limit.toFixed(2)} USD daily loss limit`,
          );
        }
      }
    } catch {
      errors.push("DAILY_LOSS_DATA_UNAVAILABLE: daily result could not be read");
    }
    return errors;
  }

  private constraintErrors(input: FastOrderInput, referencePrice: string | null): string[] {
    const constraints = this.deps.getConstraints?.(input.symbol) ?? null;
    if (!constraints) return [];
    if (input.type === "MARKET") {
      const price = referencePrice ?? input.price ?? null;
      const errors = validateMarketQty(constraints, input.qty ?? "0", price ?? "1");
      // No cached price: the hot path never fetches a ticker. Skip only the
      // notional test here; the exchange still enforces minNotional.
      return price && Number(price) > 0
        ? errors
        : errors.filter((e) => !e.includes("below minNotional"));
    }
    return validateAgainstConstraints(constraints, {
      symbol: input.symbol,
      type: input.type,
      qty: input.qty,
      price: input.price,
      stopPrice: input.stopPrice,
    });
  }

  private async lookupByClientOrderId(symbol: string, clientOrderId: string): Promise<FastNewOrderResult | null> {
    try {
      const found = await this.deps.transport.getOrder({ symbol, origClientOrderId: clientOrderId });
      if (found && found.orderId != null) return found;
      return null;
    } catch (err) {
      if (String(fastErrorCode(err)) === String(UNKNOWN_ORDER_CODE)) return null;
      throw err;
    }
  }

  private async submitIdempotent(
    params: Record<string, unknown>,
    input: FastOrderInput,
  ): Promise<FastNewOrderResult> {
    // Re-submission of a clientOrderId already known locally returns that order.
    const existing = liveState().orders.get(input.clientOrderId);
    if (existing && existing.exchangeOrderId != null && existing.status !== "REJECTED") {
      return {
        orderId: existing.exchangeOrderId,
        clientOrderId: existing.clientOrderId,
        symbol: existing.symbol,
        side: existing.side,
        type: existing.type,
        status: existing.status,
        price: existing.price,
        stopPrice: existing.stopPrice,
        origQty: existing.origQty,
        executedQty: existing.executedQty,
        avgPrice: existing.avgPrice,
        reduceOnly: existing.reduceOnly,
        closePosition: existing.closePosition,
        time: existing.time,
        updateTime: existing.updateTime,
      };
    }
    try {
      return await this.deps.transport.submitNewOrder(params);
    } catch (err) {
      if (isClockSkewError(err) && this.deps.onClockSkew) {
        // Rejected before placement: safe to resync the clock and retry once.
        await this.deps.onClockSkew();
        try {
          return await this.deps.transport.submitNewOrder(params);
        } catch (retryErr) {
          if (!isFastTimeout(retryErr)) throw retryErr;
          err = retryErr;
        }
      }
      if (!isFastTimeout(err)) throw err;
      // Timeout: the order may have landed. Look it up by clientOrderId first.
      log.warn("fast order timeout; looking up by clientOrderId", { clientOrderId: input.clientOrderId, symbol: input.symbol });
      const found = await this.lookupByClientOrderId(input.symbol, input.clientOrderId);
      if (found) return found;
      // Not found on the exchange: retry once with the SAME clientOrderId.
      try {
        return await this.deps.transport.submitNewOrder(params);
      } catch (retryErr) {
        if (!isFastTimeout(retryErr)) throw retryErr;
        const again = await this.lookupByClientOrderId(input.symbol, input.clientOrderId).catch(() => null);
        if (again) return again;
        throw new Error(
          `Order outcome unknown after timeout; clientOrderId ${input.clientOrderId} not found on exchange: ${describeFastError(retryErr)}`,
        );
      }
    }
  }

  async place(input: FastOrderInput): Promise<FastOrderOutcome> {
    const reject = (error: string, extra: Partial<FastOrderOutcome> = {}): FastOrderOutcome => ({
      ok: false,
      clientOrderId: input.clientOrderId,
      error,
      ...extra,
    });
    if (!input.clientOrderId || input.clientOrderId.length < 8 || input.clientOrderId.length > 36) {
      return reject("clientOrderId (8-36 chars) is required for every submission");
    }
    if (!input.reduceOnly && (!input.qty || Number(input.qty) <= 0)) {
      return reject("qty must be positive");
    }
    if (input.type === "LIMIT" && !input.price) return reject("LIMIT requires a price");
    if (input.type === "STOP_MARKET" && !input.stopPrice) return reject("STOP_MARKET requires a stopPrice");

    const referencePrice = this.cachedPrice(input.symbol);
    const existing = liveState().orders.get(input.clientOrderId);
    if (existing && existing.exchangeOrderId != null && existing.status !== "REJECTED") {
      // Same clientOrderId seen before (UI retry): return the stored order.
      return {
        ok: true,
        clientOrderId: input.clientOrderId,
        status: existing.status,
        exchangeOrderId: existing.exchangeOrderId,
        duplicate: true,
      };
    }
    const validation = this.constraintErrors(input, referencePrice);
    if (validation.length > 0) return reject(validation.join("; "));
    const risk = this.riskErrors(input, referencePrice);
    if (risk.length > 0) return reject(risk.join("; "));

    const params: Record<string, unknown> = {
      symbol: input.symbol,
      side: input.side,
      type: input.type,
      newClientOrderId: input.clientOrderId,
      newOrderRespType: "RESULT",
      ...(input.type === "LIMIT" ? { timeInForce: "GTC", quantity: input.qty, price: input.price } : {}),
      ...(input.type === "MARKET" ? { quantity: input.qty } : {}),
      ...(input.type === "STOP_MARKET" ? { quantity: input.qty, stopPrice: input.stopPrice, workingType: "CONTRACT_PRICE" } : {}),
      ...(input.reduceOnly ? { reduceOnly: true } : {}),
    };

    try {
      const res = await this.submitIdempotent(params, input);
      const order = toBinanceOrder(res, input, this.now());
      rememberOrder(order);
      if (order.executedQty && Number(order.executedQty) > 0) {
        applyFastFill(
          order.symbol, order.side, order.executedQty,
          order.avgPrice && Number(order.avgPrice) > 0 ? order.avgPrice : this.cachedPrice(order.symbol) ?? order.price,
          this.now(), order.updateTime, order.orderId,
        );
        this.deps.onPositionChanged?.(order.symbol);
      }
      this.deps.onAck?.(order.symbol, "place");
      return {
        ok: true,
        clientOrderId: order.clientOrderId,
        status: order.status,
        exchangeOrderId: order.orderId,
      };
    } catch (err) {
      const code = fastErrorCode(err);
      const duplicate = code != null && DUPLICATE_ORDER_CODES.has(Number(code));
      if (duplicate) {
        const found = await this.lookupByClientOrderId(input.symbol, input.clientOrderId).catch(() => null);
        if (found) {
          const order = toBinanceOrder(found, input, this.now());
          rememberOrder(order);
          return { ok: true, clientOrderId: order.clientOrderId, status: order.status, exchangeOrderId: order.orderId, duplicate: true };
        }
      }
      return reject(describeFastError(err));
    }
  }

  async cancel(clientOrderId: string, symbol: string): Promise<FastOrderOutcome> {
    const cached = liveState().orders.get(clientOrderId);
    try {
      const res = await this.deps.transport.cancelOrder({ symbol, origClientOrderId: clientOrderId });
      const order = toBinanceOrder(
        { ...res, status: res.status ?? "CANCELED" },
        {
          symbol: res.symbol ?? cached?.symbol ?? symbol,
          side: (res.side ?? cached?.side ?? "BUY") as "BUY" | "SELL",
          type: (res.type ?? cached?.type ?? "LIMIT") as FastOrderInput["type"],
          clientOrderId,
          qty: res.origQty ?? cached?.origQty,
          price: res.price ?? cached?.price,
        },
        this.now(),
      );
      rememberOrder(order);
      markOrderCanceledLocally(order.clientOrderId);
      this.deps.onAck?.(symbol, "cancel");
      return { ok: true, clientOrderId, status: order.status, exchangeOrderId: order.orderId };
    } catch (err) {
      if (isClockSkewError(err) && this.deps.onClockSkew) {
        await this.deps.onClockSkew();
        try {
          const res = await this.deps.transport.cancelOrder({ symbol, origClientOrderId: clientOrderId });
          const order = toBinanceOrder(
            { ...res, status: res.status ?? "CANCELED" },
            {
              symbol: res.symbol ?? cached?.symbol ?? symbol,
              side: (res.side ?? cached?.side ?? "BUY") as "BUY" | "SELL",
              type: (res.type ?? cached?.type ?? "LIMIT") as FastOrderInput["type"],
              clientOrderId,
              qty: res.origQty ?? cached?.origQty,
              price: res.price ?? cached?.price,
            },
            this.now(),
          );
          rememberOrder(order);
          markOrderCanceledLocally(order.clientOrderId);
          this.deps.onAck?.(symbol, "cancel");
          return { ok: true, clientOrderId, status: order.status, exchangeOrderId: order.orderId };
        } catch (retryErr) {
          return { ok: false, clientOrderId, error: describeFastError(retryErr) };
        }
      }
      return { ok: false, clientOrderId, error: describeFastError(err) };
    }
  }

  private protectiveStops(symbol: string): string[] {
    const ids: string[] = [];
    for (const o of liveState().openOrders.values()) {
      if (o.symbol !== symbol) continue;
      if (o.kind === "algo" || o.closePosition || STOP_TYPES.has(o.type)) ids.push(o.clientOrderId);
    }
    return ids;
  }

  private async cancelProtectiveStops(symbol: string): Promise<{ canceled: number; errors: string[] }> {
    let canceled = 0;
    const errors: string[] = [];
    for (const clientOrderId of this.protectiveStops(symbol)) {
      try {
        const cached = liveState().orders.get(clientOrderId);
        if (cached?.kind === "algo" && this.deps.transport.cancelAlgoOrder) {
          await this.deps.transport.cancelAlgoOrder({ clientAlgoId: clientOrderId });
        } else {
          await this.deps.transport.cancelOrder({ symbol, origClientOrderId: clientOrderId });
        }
        markOrderCanceledLocally(clientOrderId);
        canceled += 1;
      } catch (err) {
        errors.push(`${clientOrderId}: ${describeFastError(err)}`);
      }
    }
    return { canceled, errors };
  }

  /**
   * Reads the exchange position amount and applies it as authoritative state
   * with the read's start sequence. Null when the read is not available.
   */
  private async readExchangePosition(symbol: string): Promise<number | null> {
    if (!this.deps.transport.getPositionsV3) return null;
    const readSeq = beginAuthoritativeRead();
    try {
      const rows = await this.deps.transport.getPositionsV3({ symbol });
      const row = Array.isArray(rows) ? rows.find((r) => r.symbol === symbol) : undefined;
      const amt = row ? Number(row.positionAmt) : 0;
      if (!Number.isFinite(amt)) return null;
      applyAuthoritativePosition(symbol, amt, readSeq);
      return amt;
    } catch {
      return null;
    }
  }

  /**
   * Close: reduce-only MARKET order FIRST. Protective stops are cancelled only
   * after the close is confirmed filled. A failed close leaves stops untouched.
   * A plain (non reduce-only) MARKET is sent ONLY on a demo (testnet) profile
   * after a -2022 rejection, and only for the exact amount just read from the
   * exchange. Live profiles never send a plain MARKET close.
   */
  async close(symbol: string): Promise<FastOrderOutcome> {
    const pos = liveState().positions.get(symbol);
    if (!pos || Number(pos.qty) === 0) {
      return { ok: false, clientOrderId: "", error: `No open position for ${symbol}` };
    }
    // Close is not the hot path: read the exchange position amount so a stale
    // cached qty (fast fills not yet merged with the user-data stream) cannot
    // leave part of the position open. Falls back to the cached qty on failure.
    let side: "BUY" | "SELL" = pos.side === "long" ? "SELL" : "BUY";
    let qty = pos.qty;
    let exchangeExact = false;
    const initialAmt = await this.readExchangePosition(symbol);
    if (initialAmt != null) {
      if (initialAmt === 0) {
        return { ok: false, clientOrderId: "", error: `No open position for ${symbol}` };
      }
      qty = String(Math.abs(initialAmt));
      side = initialAmt > 0 ? "SELL" : "BUY";
      exchangeExact = true;
    }
    const isDemo = isDemoProfile(this.deps.cfg);
    const fail = (id: string, err: unknown): FastOrderOutcome => ({
      ok: false,
      clientOrderId: id,
      error: `CLOSE FAILED: ${describeFastError(err)}. Protective stops were NOT changed.`,
    });
    const submitClose = async (
      id: string,
      closingSide: "BUY" | "SELL",
      closingQty: string,
      reduceOnly: boolean,
    ): Promise<BinanceOrder> => {
      const sendInput: FastOrderInput = {
        symbol, side: closingSide, type: "MARKET", qty: closingQty, reduceOnly, clientOrderId: id,
      };
      const sendParams: Record<string, unknown> = {
        symbol, side: closingSide, type: "MARKET", quantity: closingQty,
        ...(reduceOnly ? { reduceOnly: true } : {}),
        newClientOrderId: id,
        newOrderRespType: "RESULT",
      };
      const res = await this.submitIdempotent(sendParams, sendInput);
      return toBinanceOrder(res, sendInput, this.now());
    };

    let clientOrderId = this.newId();
    let order: BinanceOrder | null = null;
    try {
      order = await submitClose(clientOrderId, side, qty, true);
    } catch (firstErr) {
      if (String(fastErrorCode(firstErr)) !== "-2022") return fail(clientOrderId, firstErr);
      // Re-read the exchange position, then retry the reduce-only close once.
      const freshAmt = await this.readExchangePosition(symbol);
      if (freshAmt === 0) {
        return { ok: false, clientOrderId, error: `No open position for ${symbol}` };
      }
      if (freshAmt != null) {
        qty = String(Math.abs(freshAmt));
        side = freshAmt > 0 ? "SELL" : "BUY";
        exchangeExact = true;
      }
      const retryId = this.newId();
      try {
        order = await submitClose(retryId, side, qty, true);
        clientOrderId = retryId;
      } catch (retryErr) {
        if (isDemo && exchangeExact && String(fastErrorCode(retryErr)) === "-2022") {
          // Demo Trading only: plain MARKET for the exact opposite-side amount
          // just read from the exchange can only reduce the position.
          const plainId = this.newId();
          try {
            order = await submitClose(plainId, side, qty, false);
            clientOrderId = plainId;
          } catch (plainErr) {
            return fail(plainId, plainErr);
          }
        } else {
          return fail(retryId, retryErr);
        }
      }
    }
    rememberOrder(order);
    if (Number(order.executedQty) > 0) {
      applyFastFill(
        order.symbol, order.side, order.executedQty,
        order.avgPrice && Number(order.avgPrice) > 0 ? order.avgPrice : this.cachedPrice(symbol) ?? "0",
        this.now(), order.updateTime, order.orderId,
      );
    }
    this.deps.onAck?.(symbol, "close");
    this.deps.onPositionChanged?.(symbol);
    const filled =
      order.status === "FILLED" ||
      (Number(order.executedQty) >= Number(qty) && Number(qty) > 0);
    if (!filled) {
      const message = order.status === "PARTIALLY_FILLED"
        ? `Close partially filled (${order.executedQty}/${qty}). Protective stops were NOT changed.`
        : `CLOSE FAILED: close not confirmed filled (status ${order.status}). Protective stops were NOT changed.`;
      return {
        ok: false,
        clientOrderId,
        status: order.status,
        exchangeOrderId: order.orderId,
        error: message,
      };
    }
    const stops = await this.cancelProtectiveStops(symbol);
    return {
      ok: true,
      clientOrderId,
      status: order.status,
      exchangeOrderId: order.orderId,
      stopsCanceled: stops.canceled,
      stopCancelErrors: stops.errors.length > 0 ? stops.errors : undefined,
      ...(stops.errors.length > 0
        ? { error: `Position closed, but stop cancel failed: ${stops.errors.join("; ")}` }
        : {}),
    };
  }
}

export function fastOrderServiceDepsFromManager(
  cfg: EnvConfig,
  manager: {
    persistenceProfile: PersistenceProfile;
    fastOrderChannel: { client: unknown } | null;
    metadata: { getConstraints(symbol: string): SymbolConstraints | null };
    cachedPriceOnly(symbol: string): string | null;
  },
): FastOrderServiceDeps | null {
  if (!manager.fastOrderChannel) return null;
  return {
    cfg,
    profile: manager.persistenceProfile,
    transport: manager.fastOrderChannel.client as FastOrderTransport,
    getConstraints: (symbol) => manager.metadata.getConstraints(symbol),
    getCachedPrice: (symbol) => manager.cachedPriceOnly(symbol),
  };
}
