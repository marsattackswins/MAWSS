import "server-only";

import { HOST_MAP, type EnvConfig } from "../env/config";
import { log } from "../log/logger";
import { getTimestamp } from "./clock";
import { RateLimiter } from "./ratelimit";
import { signedQuery, buildQueryString } from "./sign";
import { brokerClients, type HttpTransport, TransportTimeoutError } from "./transport";
import { getBinanceRestBreaker } from "../resilience/breakers";
import { CircuitBreakerOpenError } from "../resilience/circuit-breaker";
import type {
  AccountResponse,
  AlgoCancelAck,
  AlgoOrderLookup,
  BinanceOrder,
  BinanceAlgoOrder,
  ExchangeInfo,
  LeverageBracketRow,
  ListenKeyResponse,
  MarkPriceResponse,
  PlaceAlgoOrderParams,
  PositionRiskRow,
  PositionModeResponse,
  ServerTime,
  TickerPrice,
} from "./types";

// Re-export TransportTimeoutError so it's available to consumers
export { TransportTimeoutError } from "./transport";

export class BinanceApiError extends Error {
  constructor(
    public readonly code: number,
    public readonly exchangeMsg: string,
    public readonly httpStatus: number,
    public readonly path: string,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`Binance ${path}: [${code}] ${exchangeMsg}`);
    this.name = "BinanceApiError";
  }
}

export const ERR_TIMESTAMP = -1021;
export const ERR_UNKNOWN_ORDER = -2013;
export const ERR_UNKNOWN_CANCEL = -2011;
export const ERR_INVALID_API_KEY = -2015;
export const ERR_LISTEN_KEY = -1125;
export const ERR_REDUCE_ONLY_REJECT = -2022;
export const ERR_ALGO_ORDER_REQUIRED = -4120;
/**
 * A closePosition conditional order was submitted while the exchange sees no
 * open position for the symbol. The local position view is stale; the position
 * closed (TP/SL/liquidation) before the replacement landed.
 */
export const ERR_PROTECTION_REQUIRES_POSITION = -4509;

export type BinanceErrorCertainty = "definite_rejection" | "unknown_outcome" | "not_an_api_error";

/** HTTP 5xx responses to mutations do not prove that Binance rejected them. */
export function classifyBinanceError(err: unknown): BinanceErrorCertainty {
  if (!(err instanceof BinanceApiError)) return "not_an_api_error";
  return err.httpStatus >= 500 ? "unknown_outcome" : "definite_rejection";
}

export interface PlaceOrderParams {
  symbol: string;
  side: "BUY" | "SELL";
  type: string;
  quantity?: string;
  price?: string;
  stopPrice?: string;
  closePosition?: boolean;
  reduceOnly?: boolean;
  timeInForce?: string;
  clientOrderId?: string;
}

export class BinanceRestClient {
  private http: HttpTransport;
  private timeoutMs = 10_000;
  private ipBanUntil = 0;
  private ipBanNeedsOperatorReset = false;

  constructor(
    private readonly cfg: EnvConfig,
    private readonly limiter: RateLimiter,
    /** Invoked after a -1021 to resync before retrying once. */
    private readonly resyncClock: () => Promise<void>,
  ) {
    this.http = brokerClients().http;
  }

  setTransportForTests(http: HttpTransport): void {
    this.http = http;
  }

  setTimeoutMs(ms: number): void {
    this.timeoutMs = ms;
  }

  setSleeperForTests(sleep: (ms: number) => Promise<void>): void {
    this.limiter.setSleeperForTests(sleep);
  }

  private host(): string {
    const h = HOST_MAP[this.cfg.env];
    if (!h.rest) throw new Error(`No Binance REST host for MAWS_ENV=${this.cfg.env}`);
    return h.rest;
  }

  private async raw(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    query: string,
    headers: Record<string, string>,
    bypassBreaker = false,
    signed?: { params: Record<string, string | number>; recvWindow: number },
  ): Promise<unknown> {
    const operation = async () => {
      if (this.ipBanNeedsOperatorReset || Date.now() < this.ipBanUntil) {
        throw new BinanceApiError(418, "Local Binance IP-ban pause is active; confirm the ban has expired before restarting MAWS", 418, path);
      }
      await this.limiter.acquire();
      // Sign AFTER the limiter wait: a request that queued for a rate-limit
      // slot must not carry a timestamp that is already older than recvWindow
      // when it is finally sent (that caused spurious -1021 rejections).
      const finalQuery = signed
        ? signedQuery(signed.params, this.cfg.binanceApiSecret ?? "", getTimestamp(), signed.recvWindow)
        : query;
      const url = `${this.host()}${path}${finalQuery ? `?${finalQuery}` : ""}`;
      let res;
      try {
        res = await this.http.request({ method, url, headers, timeoutMs: this.timeoutMs });
      } catch (err) {
        if (err instanceof TransportTimeoutError) throw err;
        throw err;
      }
      this.limiter.observe(res.headers);
      const retryAfterMs = parseRetryAfterMs(res.headers);
      let parsed: unknown;
      try {
        parsed = res.body.length > 0 ? JSON.parse(res.body) : {};
      } catch {
        throw new BinanceApiError(-1000, `Unparseable response from ${path}`, res.status, path, retryAfterMs);
      }
      if (res.status >= 400 || (parsed && typeof parsed === "object" && "code" in (parsed as object) && "msg" in (parsed as object) && res.status !== 200)) {
        const p = parsed as { code?: number; msg?: string };
        if (res.status === 418) {
          if (retryAfterMs == null) this.ipBanNeedsOperatorReset = true;
          else this.ipBanUntil = Date.now() + retryAfterMs;
        }
        throw new BinanceApiError(p.code ?? -1000, p.msg ?? `HTTP ${res.status}`, res.status, path, retryAfterMs);
      }
      return parsed;
    };
    if (bypassBreaker) return operation();
    return getBinanceRestBreaker().execute(operation);
  }

  private async signedRequest<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    params: Record<string, string | number> = {},
    retriedAfterResync = false,
    bypassBreaker = false,
    recvWindowOverride?: number,
  ): Promise<T> {
    if (!this.cfg.binanceApiKey || !this.cfg.binanceApiSecret) {
      throw new Error("Binance credentials are not configured");
    }
    try {
      return (await this.raw(method, path, "", { "X-MBX-APIKEY": this.cfg.binanceApiKey }, bypassBreaker, {
        params,
        recvWindow: recvWindowOverride ?? this.cfg.recvWindowMs,
      })) as T;
    } catch (err) {
      if (err instanceof BinanceApiError && err.httpStatus === 418) {
        log.error("Binance HTTP 418 received; submissions paused until Retry-After expires", {
          path,
          retryAfterMs: err.retryAfterMs,
          operatorResetRequired: err.retryAfterMs == null,
        });
        throw err;
      }
      if (err instanceof BinanceApiError && err.httpStatus === 429) {
        // Never sleep inside the request (and therefore inside a mutation
        // lock): record the Retry-After cooldown and fail this call at once.
        // The limiter makes the next request wait before it is sent.
        if (err.retryAfterMs != null) {
          const delayMs = Math.min(30_000, err.retryAfterMs);
          this.limiter.noteRetryAfter(delayMs);
          log.warn("Binance HTTP 429 Retry-After recorded as rate-limiter cooldown", {
            path,
            retryAfterMs: delayMs,
          });
        }
        throw err;
      }
      if (err instanceof BinanceApiError && err.code === ERR_TIMESTAMP && !retriedAfterResync) {
        log.warn("timestamp rejected (-1021); resyncing clock and retrying once", { path });
        await this.resyncClock();
        // A slow network can deliver a valid request after the normal
        // recvWindow; retry once with a wider window (Binance allows up to 60s).
        const wideWindow = Math.max(this.cfg.recvWindowMs, 30_000);
        return this.signedRequest<T>(method, path, params, true, bypassBreaker, wideWindow);
      }
      throw err;
    }
  }

  private async keyOnly<T>(method: "POST" | "PUT" | "DELETE", path: string, params: Record<string, string | number> = {}): Promise<T> {
    if (!this.cfg.binanceApiKey) throw new Error("Binance credentials are not configured");
    const query = buildQueryString(params);
    return (await this.raw(method, path, query, { "X-MBX-APIKEY": this.cfg.binanceApiKey })) as T;
  }

  // ---------------- public ----------------

  getTime(): Promise<ServerTime> {
    return this.raw("GET", "/fapi/v1/time", "", {}) as Promise<ServerTime>;
  }

  getExchangeInfo(): Promise<ExchangeInfo> {
    return this.raw("GET", "/fapi/v1/exchangeInfo", "", {}) as Promise<ExchangeInfo>;
  }

  getTickerPrice(symbol: string): Promise<TickerPrice> {
    return this.raw("GET", "/fapi/v1/ticker/price", buildQueryString({ symbol }), {}) as Promise<TickerPrice>;
  }

  /** Public mark-price (premium index) endpoint used for PnL refreshes. */
  getMarkPrice(symbol: string): Promise<MarkPriceResponse> {
    return this.raw("GET", "/fapi/v1/premiumIndex", buildQueryString({ symbol }), {}) as Promise<MarkPriceResponse>;
  }

  // ---------------- signed read ----------------

  getAccount(): Promise<AccountResponse> {
    return this.signedRequest<AccountResponse>("GET", "/fapi/v2/account");
  }

  getPositionRisk(symbol?: string): Promise<PositionRiskRow[]> {
    return this.signedRequest<PositionRiskRow[]>("GET", "/fapi/v2/positionRisk", symbol ? { symbol } : {});
  }

  /** Emergency path: deliberately bypasses the normal REST breaker. */
  getPositionRiskEmergency(symbol?: string): Promise<PositionRiskRow[]> {
    return this.signedRequest<PositionRiskRow[]>("GET", "/fapi/v2/positionRisk", symbol ? { symbol } : {}, false, true);
  }

  /** Emergency path: deliberately bypasses the normal REST breaker. */
  getOpenOrdersEmergency(symbol?: string): Promise<BinanceOrder[]> {
    return this.signedRequest<BinanceOrder[]>("GET", "/fapi/v1/openOrders", symbol ? { symbol } : {}, false, true);
  }

  getOpenOrders(symbol?: string): Promise<BinanceOrder[]> {
    return this.signedRequest<BinanceOrder[]>("GET", "/fapi/v1/openOrders", symbol ? { symbol } : {});
  }

  getOpenAlgoOrders(symbol: string): Promise<BinanceAlgoOrder[]> {
    if (!symbol) throw new Error("A symbol is required to list open algo orders");
    return this.signedRequest<BinanceAlgoOrder[]>("GET", "/fapi/v1/openAlgoOrders", { symbol });
  }

  /** Emergency path: list conditional orders without the normal breaker. */
  getOpenAlgoOrdersEmergency(symbol: string): Promise<BinanceAlgoOrder[]> {
    if (!symbol) throw new Error("A symbol is required to list open algo orders");
    return this.signedRequest<BinanceAlgoOrder[]>("GET", "/fapi/v1/openAlgoOrders", { symbol }, false, true);
  }

  getAlgoOrder(lookup: AlgoOrderLookup): Promise<BinanceAlgoOrder> {
    return this.signedRequest<BinanceAlgoOrder>(
      "GET",
      "/fapi/v1/algoOrder",
      this.algoLookupParams(lookup),
    );
  }

  placeAlgoOrder(params: PlaceAlgoOrderParams): Promise<BinanceAlgoOrder> {
    if (params.clientAlgoId && !/^[.A-Z:/a-z0-9_-]{1,36}$/.test(params.clientAlgoId)) {
      throw new Error("clientAlgoId must contain 1-36 Binance-supported characters");
    }
    const query: Record<string, string | number> = {
      algoType: params.algoType,
      symbol: params.symbol,
      side: params.side,
      type: params.type,
      triggerPrice: params.triggerPrice,
    };
    if (params.closePosition) query.closePosition = "true";
    if (params.quantity != null) query.quantity = params.quantity;
    if (params.reduceOnly != null) query.reduceOnly = String(params.reduceOnly);
    if (params.positionSide) query.positionSide = params.positionSide;
    if (params.workingType) query.workingType = params.workingType;
    if (params.priceProtect != null) query.priceProtect = String(params.priceProtect);
    if (params.clientAlgoId) query.clientAlgoId = params.clientAlgoId;
    if (params.newOrderRespType) query.newOrderRespType = params.newOrderRespType;
    return this.signedRequest<BinanceAlgoOrder>("POST", "/fapi/v1/algoOrder", query);
  }

  /** Returns a cancellation acknowledgement, not the canceled order's state. */
  cancelAlgoOrder(lookup: AlgoOrderLookup): Promise<AlgoCancelAck> {
    return this.signedRequest<AlgoCancelAck>(
      "DELETE",
      "/fapi/v1/algoOrder",
      this.algoLookupParams(lookup),
    );
  }

  cancelAllAlgoOrders(symbol: string): Promise<AlgoCancelAck[]> {
    if (!symbol) throw new Error("A symbol is required to cancel open algo orders");
    return this.signedRequest<AlgoCancelAck[]>("DELETE", "/fapi/v1/algoOpenOrders", { symbol });
  }

  /** Emergency path: cancel every conditional order without the normal breaker. */
  cancelAllAlgoOrdersEmergency(symbol: string): Promise<AlgoCancelAck[]> {
    if (!symbol) throw new Error("A symbol is required to cancel open algo orders");
    return this.signedRequest<AlgoCancelAck[]>("DELETE", "/fapi/v1/algoOpenOrders", { symbol }, false, true);
  }

  /**
   * Historical orders for one symbol, newest first. Read-only history used
   * for durable order backfill and hydration; results never drive execution.
   */
  getAllOrders(
    symbol: string,
    options: { orderId?: number; startTime?: number; endTime?: number; limit?: number } = {},
  ): Promise<BinanceOrder[]> {
    return this.signedRequest<BinanceOrder[]>("GET", "/fapi/v1/allOrders", {
      symbol,
      limit: options.limit ?? 1000,
      ...(options.orderId != null ? { orderId: options.orderId } : {}),
      ...(options.startTime != null ? { startTime: options.startTime } : {}),
      ...(options.endTime != null ? { endTime: options.endTime } : {}),
    });
  }

  /** Returns null when the exchange reports the order does not exist (-2013). */
  async getOrder(symbol: string, orderId?: number, origClientOrderId?: string): Promise<BinanceOrder | null> {
    try {
      return await this.signedRequest<BinanceOrder>("GET", "/fapi/v1/order", {
        symbol,
        ...(orderId != null ? { orderId } : {}),
        ...(origClientOrderId ? { origClientOrderId } : {}),
      });
    } catch (err) {
      if (err instanceof BinanceApiError && err.code === ERR_UNKNOWN_ORDER) return null;
      throw err;
    }
  }

  getUserTrades(
    symbol: string,
    limitOrOptions: number | { limit?: number; startTime?: number; endTime?: number; fromId?: number } = 100,
  ): Promise<Array<{ id: number; orderId: number; price: string; qty: string; realizedPnl: string; commission: string; commissionAsset: string; time: number; side: string }>> {
    const options = typeof limitOrOptions === "number" ? { limit: limitOrOptions } : limitOrOptions;
    return this.signedRequest("GET", "/fapi/v1/userTrades", {
      symbol,
      limit: options.limit ?? 100,
      ...(options.startTime != null ? { startTime: options.startTime } : {}),
      ...(options.endTime != null ? { endTime: options.endTime } : {}),
      ...(options.fromId != null ? { fromId: options.fromId } : {}),
    });
  }

  /**
   * Account income history: REALIZED_PNL, COMMISSION, FUNDING_FEE rows.
   * Binance reports `income` (amount), `asset`, `symbol`, `incomeType`,
   * `time` and `tranId` (unique per income record; 0 for some types).
   */
  getIncome(
    options: { symbol?: string; incomeType?: string; startTime?: number; endTime?: number; limit?: number } = {},
  ): Promise<Array<{ tranId: number; incomeType?: string; type?: string; symbol: string | null; income: string; asset: string; time: number }>> {
    return this.signedRequest("GET", "/fapi/v1/income", {
      ...(options.symbol ? { symbol: options.symbol } : {}),
      ...(options.incomeType ? { incomeType: options.incomeType } : {}),
      ...(options.startTime != null ? { startTime: options.startTime } : {}),
      ...(options.endTime != null ? { endTime: options.endTime } : {}),
      limit: options.limit ?? 1000,
    });
  }

  getLeverageBrackets(symbol?: string): Promise<LeverageBracketRow[]> {
    return this.signedRequest<LeverageBracketRow[]>("GET", "/fapi/v1/leverageBracket", symbol ? { symbol } : {});
  }

  /** Sets the account's per-symbol initial-leverage for new positions. */
  changeLeverage(symbol: string, leverage: number): Promise<{ leverage: number; maxNotionalValue: string }> {
    return this.signedRequest<{ leverage: number; maxNotionalValue: string }>("POST", "/fapi/v1/leverage", {
      symbol,
      leverage: Math.floor(leverage),
    });
  }

  /** Returns the account position mode; false is Binance one-way mode. */
  getPositionMode(): Promise<PositionModeResponse> {
    return this.signedRequest<PositionModeResponse>("GET", "/fapi/v1/positionSide/dual");
  }

  // ---------------- trade ----------------

  placeOrder(params: PlaceOrderParams): Promise<BinanceOrder> {
    return this.placeOrderInternal(params, false);
  }

  /** Emergency path: deliberate bypass of normal submission breaker. */
  placeOrderEmergency(params: PlaceOrderParams): Promise<BinanceOrder> {
    return this.placeOrderInternal(params, true);
  }

  private placeOrderInternal(params: PlaceOrderParams, bypassBreaker: boolean): Promise<BinanceOrder> {
    if (params.type === "STOP_MARKET" || params.type === "TAKE_PROFIT_MARKET") {
      throw new Error(`${params.type} must be submitted through the Binance Algo Order API`);
    }
    const p: Record<string, string | number> = { symbol: params.symbol, side: params.side, type: params.type };
    if (params.quantity != null) p.quantity = params.quantity;
    if (params.price != null) p.price = params.price;
    if (params.stopPrice != null) p.stopPrice = params.stopPrice;
    if (params.closePosition) p.closePosition = "true";
    if (params.reduceOnly) p.reduceOnly = "true";
    if (params.timeInForce) p.timeInForce = params.timeInForce;
    if (params.clientOrderId) p.newClientOrderId = params.clientOrderId;
    return this.signedRequest<BinanceOrder>("POST", "/fapi/v1/order", p, false, bypassBreaker);
  }

  cancelOrder(symbol: string, orderId?: number, origClientOrderId?: string): Promise<BinanceOrder> {
    return this.signedRequest<BinanceOrder>("DELETE", "/fapi/v1/order", {
      symbol,
      ...(orderId != null ? { orderId } : {}),
      ...(origClientOrderId ? { origClientOrderId } : {}),
    });
  }

  /** Emergency bulk cancellation, intentionally outside the normal breaker. */
  cancelAllOpenOrdersEmergency(symbol: string): Promise<BinanceOrder[]> {
    return this.signedRequest<BinanceOrder[]>("DELETE", "/fapi/v1/allOpenOrders", { symbol }, false, true);
  }

  private algoLookupParams(lookup: AlgoOrderLookup): Record<string, string | number> {
    const hasAlgoId = lookup.algoId != null;
    const hasClientAlgoId = !!lookup.clientAlgoId;
    if (hasAlgoId === hasClientAlgoId) {
      throw new Error("Provide exactly one of algoId or clientAlgoId");
    }
    if (lookup.clientAlgoId && !/^[.A-Z:/a-z0-9_-]{1,36}$/.test(lookup.clientAlgoId)) {
      throw new Error("clientAlgoId must contain 1-36 Binance-supported characters");
    }
    return hasAlgoId
      ? { algoId: lookup.algoId! }
      : { clientAlgoId: lookup.clientAlgoId! };
  }

  // ---------------- user data stream ----------------

  createListenKey(): Promise<ListenKeyResponse> {
    return this.keyOnly<ListenKeyResponse>("POST", "/fapi/v1/listenKey");
  }

  keepaliveListenKey(listenKey: string): Promise<unknown> {
    return this.keyOnly("PUT", "/fapi/v1/listenKey", { listenKey });
  }

  closeListenKey(listenKey: string): Promise<unknown> {
    return this.keyOnly("DELETE", "/fapi/v1/listenKey", { listenKey });
  }
}

function parseRetryAfterMs(headers: Record<string, string>): number | null {
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
  if (!entry) return null;
  const seconds = Number(entry);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const timestamp = Date.parse(entry);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
  return null;
}
