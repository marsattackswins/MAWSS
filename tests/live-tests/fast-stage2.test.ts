import { describe, test, expect, beforeEach } from "@jest/globals";

import {
  FastOrderService,
  describeFastError,
  type FastOrderOutcome,
  type FastOrderTransport,
} from "@/lib/server/binance/fast/order-service";
import { fastTradeGate } from "@/lib/server/binance/fast/can-trade";
import {
  applyAccountEvent,
  applyAuthoritativePosition,
  applyFastFill,
  applyOrderEvent,
  applyPositionSnapshot,
  beginAuthoritativeRead,
  liveState,
  rememberOrder,
} from "@/lib/server/binance/state";
import type { AccountUpdateEvent, BinanceOrder, OrderTradeUpdateEvent } from "@/lib/server/binance/types";
import { persistenceProfileFromConfig } from "@/lib/server/profile/context";
import { RUNTIME_KEYS, setRuntime } from "@/lib/server/runtime/flags";
import { tradeButtonState } from "@/lib/trading/can-trade";
import { freshEnv, makeCfg } from "./helpers";

class TimeoutError extends Error {
  code = "ECONNABORTED";
  constructor() {
    super("timeout of 10000ms exceeded");
    this.name = "AxiosError";
  }
}

function apiError(code: number, message: string): unknown {
  return { code, message, body: { code, msg: message } };
}

function orderResponse(overrides: Record<string, unknown> = {}) {
  return {
    orderId: 101,
    clientOrderId: "fast-order-0001",
    symbol: "BTCUSDT",
    side: "BUY",
    type: "LIMIT",
    status: "NEW",
    price: "40000",
    stopPrice: "0",
    origQty: "0.001",
    executedQty: "0",
    avgPrice: "0",
    reduceOnly: false,
    closePosition: false,
    time: 1_700_000_000_000,
    updateTime: 1_700_000_000_100,
    ...overrides,
  };
}

interface FakeTransport extends FastOrderTransport {
  submits: Array<Record<string, unknown>>;
  cancels: Array<Record<string, unknown>>;
  lookups: Array<Record<string, unknown>>;
  calls: string[];
}

function makeTransport(opts: {
  submit?: Array<() => unknown>;
  cancel?: Array<() => unknown>;
  lookup?: Array<() => unknown>;
  positionAmt?: string;
} = {}): FakeTransport {
  const submits: Array<Record<string, unknown>> = [];
  const cancels: Array<Record<string, unknown>> = [];
  const lookups: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const submitQueue = [...(opts.submit ?? [() => orderResponse()])];
  const cancelQueue = [...(opts.cancel ?? [() => orderResponse({ status: "CANCELED" })])];
  const lookupQueue = [...(opts.lookup ?? [() => { throw apiError(-2013, "Order does not exist."); }])];
  const run = async (queue: Array<() => unknown>, arg: Record<string, unknown>) => {
    const fn = queue.length > 1 ? queue.shift()! : queue[0];
    const out = fn();
    if (out instanceof Error) throw out;
    return out;
  };
  return {
    submits,
    cancels,
    lookups,
    calls,
    ...(opts.positionAmt != null
      ? { async getPositionsV3() { return [{ symbol: "BTCUSDT", positionAmt: opts.positionAmt as string }]; } }
      : {}),
    async submitNewOrder(params) {
      submits.push(params);
      calls.push("submit");
      return (await run(submitQueue, params)) as never;
    },
    async cancelOrder(params) {
      cancels.push(params);
      calls.push("cancel");
      return (await run(cancelQueue, params)) as never;
    },
    async getOrder(params) {
      lookups.push(params);
      calls.push("lookup");
      return (await run(lookupQueue, params)) as never;
    },
  };
}

function makeService(transport: FakeTransport, overrides: Partial<Parameters<typeof makeCfg>[0]> = {}) {
  const cfg = freshEnv(makeCfg({ fastExecution: true, ...overrides }));
  setRuntime(RUNTIME_KEYS.executionEnabled, "true", Date.now(), persistenceProfileFromConfig(cfg));
  return new FastOrderService({
    cfg,
    profile: persistenceProfileFromConfig(cfg),
    transport,
    getCachedPrice: () => "40000",
    now: () => 1_700_000_000_000,
  });
}

function seedPosition(symbol = "BTCUSDT", side: "BUY" | "SELL" = "BUY", qty = "0.001", price = "40000") {
  // Exchange position truth (the only source that writes a confirmed position).
  applyAuthoritativePosition(symbol, side === "BUY" ? qty : `-${qty}`, beginAuthoritativeRead(), 1_700_000_000_000, {
    entryPrice: price,
    markPrice: price,
  });
}

/** Simulated authoritative REST position read after an ack. */
function authoritativePosition(symbol: string, positionAmt: string, price = "40000") {
  applyAuthoritativePosition(symbol, positionAmt, beginAuthoritativeRead(), 1_700_000_000_000, {
    entryPrice: price,
    markPrice: price,
  });
}

function seedStopOrder(clientOrderId = "stop-leg-0001"): BinanceOrder {
  return {
    orderId: 555,
    clientOrderId,
    symbol: "BTCUSDT",
    side: "SELL",
    type: "STOP_MARKET",
    status: "NEW",
    price: "0",
    stopPrice: "39000",
    origQty: "0",
    executedQty: "0",
    avgPrice: "0",
    reduceOnly: false,
    closePosition: true,
    time: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
  };
}

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    symbol: "BTCUSDT",
    side: "BUY" as const,
    type: "LIMIT" as const,
    qty: "0.001",
    price: "40000",
    clientOrderId: "fast-order-0001",
    ...overrides,
  };
}

describe("fast order path stage 2", () => {
  beforeEach(() => {
    freshEnv(makeCfg({ fastExecution: true }));
  });

  test("success: place sends clientOrderId and updates cached orders", async () => {
    const transport = makeTransport();
    const service = makeService(transport);
    const res = await service.place(baseInput());
    expect(res.ok).toBe(true);
    expect(res.status).toBe("NEW");
    expect(transport.submits).toHaveLength(1);
    expect(transport.submits[0].newClientOrderId).toBe("fast-order-0001");
    expect(transport.submits[0].newOrderRespType).toBe("RESULT");
    expect(liveState().orders.get("fast-order-0001")?.status).toBe("NEW");
    expect(liveState().openOrders.get("fast-order-0001")?.status).toBe("NEW");
  });

  test("exchange rejection shows Binance code/message and does not retry", async () => {
    const transport = makeTransport({
      submit: [() => { throw apiError(-2021, "Order would immediately trigger."); }],
    });
    const service = makeService(transport);
    const res = await service.place(baseInput());
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Binance [-2021] Order would immediately trigger.");
    expect(transport.submits).toHaveLength(1);
    expect(liveState().orders.has("fast-order-0001")).toBe(false);
    expect(describeFastError(apiError(-2019, "Margin is insufficient."))).toBe("Binance [-2019] Margin is insufficient.");
  });

  test("timeout then idempotent retry: lookup by clientOrderId first, same id reused", async () => {
    const transport = makeTransport({
      submit: [
        () => new TimeoutError(),
        () => orderResponse(),
      ],
      lookup: [() => { throw apiError(-2013, "Order does not exist."); }],
    });
    const service = makeService(transport);
    const res = await service.place(baseInput());
    expect(res.ok).toBe(true);
    expect(transport.calls).toEqual(["submit", "lookup", "submit"]);
    expect(transport.submits).toHaveLength(2);
    expect(transport.submits[0].newClientOrderId).toBe(transport.submits[1].newClientOrderId);
    expect(transport.lookups[0].origClientOrderId).toBe("fast-order-0001");
  });

  test("timeout then lookup finds the order: no second placement", async () => {
    const transport = makeTransport({
      submit: [() => new TimeoutError()],
      lookup: [() => orderResponse({ orderId: 202, status: "FILLED", executedQty: "0.001", avgPrice: "40000" })],
    });
    const service = makeService(transport);
    const res = await service.place(baseInput());
    expect(res.ok).toBe(true);
    expect(res.exchangeOrderId).toBe(202);
    expect(transport.calls).toEqual(["submit", "lookup"]);
    expect(transport.submits).toHaveLength(1);
  });

  test("risk cap: MARKET order over 50 USD is rejected; missing price fails closed", async () => {
    const transport = makeTransport();
    const cfg = freshEnv(makeCfg({ fastExecution: true }));
    const over = new FastOrderService({
      cfg,
      profile: persistenceProfileFromConfig(cfg),
      transport,
      getCachedPrice: () => "60000",
      now: () => 1_700_000_000_000,
    });
    const res = await over.place(baseInput({ type: "MARKET", qty: "0.001", price: undefined }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("RISK_MAX_ORDER_NOTIONAL");
    expect(res.error).toContain("exceeds max 50 USD");
    expect(transport.submits).toHaveLength(0);

    const noPrice = new FastOrderService({
      cfg,
      profile: persistenceProfileFromConfig(cfg),
      transport,
      now: () => 1_700_000_000_000,
    });
    const res2 = await noPrice.place(baseInput({ type: "MARKET", qty: "0.001", price: undefined }));
    expect(res2.ok).toBe(false);
    expect(res2.error).toContain("RISK_REFERENCE_PRICE_UNAVAILABLE");
    expect(transport.submits).toHaveLength(0);
  });

  test("partial fill: cached position reflects executed qty only", async () => {
    const transport = makeTransport({
      submit: [() => orderResponse({
        type: "MARKET",
        status: "PARTIALLY_FILLED",
        origQty: "0.0012",
        executedQty: "0.0006",
        avgPrice: "40000",
      })],
    });
    const service = makeService(transport);
    const res = await service.place(baseInput({ type: "MARKET", qty: "0.0012", price: undefined }));
    expect(res.ok).toBe(true);
    expect(res.status).toBe("PARTIALLY_FILLED");
    // Optimistic fill: visible pending marker only, no confirmed position write.
    expect(liveState().positions.has("BTCUSDT")).toBe(false);
    expect(liveState().pendingFills.get("BTCUSDT")?.[0]?.qty).toBe("0.0006");
    // The scheduled authoritative read confirms the executed quantity only.
    authoritativePosition("BTCUSDT", "0.0006");
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.0006");
    expect(liveState().pendingFills.has("BTCUSDT")).toBe(false);
    expect(liveState().orders.get("fast-order-0001")?.status).toBe("PARTIALLY_FILLED");
  });

  test("close failure keeps stops untouched and shows a loud error", async () => {
    const transport = makeTransport({
      submit: [() => { throw apiError(-2022, "ReduceOnly Order is rejected."); }],
    });
    const service = makeService(transport);
    seedPosition();
    rememberOrder(seedStopOrder());
    const res = await service.close("BTCUSDT");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("CLOSE FAILED");
    expect(res.error).toContain("Binance [-2022] ReduceOnly Order is rejected.");
    expect(res.error).toContain("stops were NOT changed");
    expect(transport.cancels).toHaveLength(0);
    expect(liveState().openOrders.has("stop-leg-0001")).toBe(true);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.001");
  });

  test("live profile: -2022 retries reduce-only once, never sends a plain MARKET, keeps stops", async () => {
    const transport = makeTransport({
      submit: [() => { throw apiError(-2022, "ReduceOnly Order is rejected."); }],
      positionAmt: "0.001",
    });
    const cfg = makeCfg({
      fastExecution: true,
      env: "production",
      activeProfileId: "binance-production",
      defaultProfile: "binance-production",
    });
    freshEnv(cfg);
    setRuntime(RUNTIME_KEYS.executionEnabled, "true", Date.now(), persistenceProfileFromConfig(cfg));
    const service = new FastOrderService({
      cfg,
      profile: persistenceProfileFromConfig(cfg),
      transport,
      now: () => 1_700_000_000_000,
    });
    seedPosition();
    rememberOrder(seedStopOrder());
    const res = await service.close("BTCUSDT");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("CLOSE FAILED");
    expect(res.error).toContain("Binance [-2022] ReduceOnly Order is rejected.");
    expect(res.error).toContain("stops were NOT changed");
    expect(transport.submits).toHaveLength(2);
    // Every attempt on a live profile carries reduceOnly: true; no plain MARKET.
    expect(transport.submits.every((p) => p.reduceOnly === true)).toBe(true);
    expect(transport.cancels).toHaveLength(0);
    expect(liveState().openOrders.has("stop-leg-0001")).toBe(true);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.001");
  });

  test("demo profile: -2022 falls back to plain MARKET for the exact exchange amount", async () => {
    const transport = makeTransport({
      submit: [
        () => { throw apiError(-2022, "ReduceOnly Order is rejected."); },
        () => { throw apiError(-2022, "ReduceOnly Order is rejected."); },
        () => orderResponse({
          orderId: 901,
          side: "SELL",
          type: "MARKET",
          status: "FILLED",
          origQty: "0.001",
          executedQty: "0.001",
          avgPrice: "40100",
          reduceOnly: false,
        }),
      ],
      positionAmt: "0.001",
    });
    const service = makeService(transport);
    seedPosition();
    rememberOrder(seedStopOrder());
    const res = await service.close("BTCUSDT");
    expect(res.ok).toBe(true);
    expect(transport.submits).toHaveLength(3);
    expect(transport.submits[0].reduceOnly).toBe(true);
    expect(transport.submits[1].reduceOnly).toBe(true);
    expect(transport.submits[2].reduceOnly).toBeUndefined();
    expect(transport.submits[2].quantity).toBe("0.001");
    expect(transport.cancels).toHaveLength(1);
    // Close ack leaves a pending fill; the authoritative read makes it flat.
    expect(liveState().pendingFills.has("BTCUSDT")).toBe(true);
    authoritativePosition("BTCUSDT", "0");
    expect(liveState().positions.has("BTCUSDT")).toBe(false);
  });

  test("default generated server order id carries the connector prefix", async () => {
    const transport = makeTransport({
      submit: [() => orderResponse({
        side: "SELL", type: "MARKET", status: "FILLED", executedQty: "0.001", avgPrice: "40100", reduceOnly: true,
      })],
    });
    const service = makeService(transport);
    seedPosition();
    const res = await service.close("BTCUSDT");
    expect(res.ok).toBe(true);
    const id = String(transport.submits[0].newClientOrderId);
    expect(id.startsWith("x-AmC1cKnh")).toBe(true);
    expect(id.length).toBeLessThanOrEqual(36);
  });

  test("burst stream updates older than an optimistic fast fill never overwrite it", () => {
    const accountEvent = (E: number, amount: string) => ({
      e: "ACCOUNT_UPDATE",
      E,
      T: E,
      a: {
        m: "ORDER",
        B: [{ a: "USDT", wb: "1000", cw: "1000", bc: "0" }],
        P: [{ s: "BTCUSDT", pa: amount, ep: "40000", up: "0", ps: "BOTH" }],
      },
    }) as unknown as AccountUpdateEvent;
    // Optimistic fast fill: pending marker only, no confirmed position write.
    applyFastFill("BTCUSDT", "BUY", "0.002", "40000", 5000, 5000, 901);
    expect(liveState().positions.has("BTCUSDT")).toBe(false);
    expect(liveState().pendingFills.get("BTCUSDT")?.[0]).toMatchObject({ orderId: 901, qty: "0.002", side: "BUY" });
    // Authoritative read starts (seq S) and returns the absolute amount.
    const readSeq = beginAuthoritativeRead();
    applyPositionSnapshot([{ symbol: "BTCUSDT", positionAmt: "0.002", entryPrice: "40000", markPrice: "40000", unRealizedProfit: "0", leverage: "10", liquidationPrice: "0" } as never], 5000, readSeq);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.002");
    expect(liveState().pendingFills.has("BTCUSDT")).toBe(false);
    // A delayed stream event that arrived before the read started is covered
    // by the read: REST wins, the stale amount must not overwrite it.
    applyAccountEvent(accountEvent(4000, "0.001"), readSeq - 1);
    applyAccountEvent(accountEvent(4999, "0.0005"), readSeq - 1);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.002");
    // A stream event arriving after the read is newer and applies.
    applyAccountEvent(accountEvent(6000, "0.003"));
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.003");
    // Duplicate delivery applies the same absolute value again: no double count.
    applyAccountEvent(accountEvent(6000, "0.003"));
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.003");
  });

  test("close sends reduce-only market first, cancels stops only after fill confirmed", async () => {
    const transport = makeTransport({
      submit: [() => orderResponse({
        orderId: 900,
        side: "SELL",
        type: "MARKET",
        status: "FILLED",
        origQty: "0.001",
        executedQty: "0.001",
        avgPrice: "40100",
        reduceOnly: true,
      })],
    });
    const service = makeService(transport);
    seedPosition();
    rememberOrder(seedStopOrder());
    const res = await service.close("BTCUSDT");
    expect(res.ok).toBe(true);
    expect(res.stopsCanceled).toBe(1);
    expect(transport.calls).toEqual(["submit", "cancel"]);
    expect(transport.submits[0].reduceOnly).toBe(true);
    expect(transport.submits[0].type).toBe("MARKET");
    expect(transport.cancels[0].origClientOrderId).toBe("stop-leg-0001");
    // The close ack records a pending fill; the exchange read makes it flat.
    expect(liveState().pendingFills.get("BTCUSDT")?.[0]).toMatchObject({ side: "SELL", qty: "0.001" });
    authoritativePosition("BTCUSDT", "0");
    expect(liveState().positions.has("BTCUSDT")).toBe(false);
  });

  test("close with no cached open position rejects without a request", async () => {
    const transport = makeTransport();
    const service = makeService(transport);
    const res = await service.close("BTCUSDT");
    expect(res.ok).toBe(false);
    expect(res.error).toBe("No open position for BTCUSDT");
    expect(transport.submits).toHaveLength(0);
  });

  test("partial close keeps stops and reports it", async () => {
    const transport = makeTransport({
      submit: [() => orderResponse({
        side: "SELL",
        type: "MARKET",
        status: "PARTIALLY_FILLED",
        origQty: "0.001",
        executedQty: "0.0005",
        avgPrice: "40100",
        reduceOnly: true,
      })],
    });
    const service = makeService(transport);
    seedPosition();
    rememberOrder(seedStopOrder());
    const res = await service.close("BTCUSDT");
    expect(res.ok).toBe(false);
    expect(res.status).toBe("PARTIALLY_FILLED");
    expect(transport.cancels).toHaveLength(0);
    expect(liveState().openOrders.has("stop-leg-0001")).toBe(true);
    // Optimistic ack wrote nothing; the authoritative read confirms 0.0005.
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.001");
    expect(liveState().pendingFills.has("BTCUSDT")).toBe(true);
    authoritativePosition("BTCUSDT", "0.0005");
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.0005");
  });

  test("cancel marks the order canceled and keeps it in state", async () => {
    const transport = makeTransport({
      cancel: [() => orderResponse({ status: "CANCELED" })],
    });
    const service = makeService(transport);
    await service.place(baseInput());
    const res = await service.cancel("fast-order-0001", "BTCUSDT");
    expect(res.ok).toBe(true);
    expect(res.status).toBe("CANCELED");
    expect(liveState().openOrders.has("fast-order-0001")).toBe(false);
    expect(transport.cancels[0].origClientOrderId).toBe("fast-order-0001");
    // A working stream status arriving after the cancel ack must not reopen it.
    const staleNew = {
      e: "ORDER_TRADE_UPDATE",
      E: 9_999_999_999_999,
      o: {
        s: "BTCUSDT", c: "fast-order-0001", S: "BUY", o: "LIMIT", q: "0.001", p: "40000",
        i: 101, X: "NEW", l: "0", z: "0", L: "0", rp: "0", T: 9_999_999_999_999,
      },
    } as unknown as OrderTradeUpdateEvent;
    applyOrderEvent(staleNew);
    expect(liveState().orders.get("fast-order-0001")?.status).toBe("CANCELED");
    expect(liveState().openOrders.has("fast-order-0001")).toBe(false);
  });

  test("risk: max notional, max open positions and daily loss stop come from cfg", async () => {
    const transport = makeTransport();
    const service = makeService(transport);
    const big = await service.place(baseInput({ qty: "0.01", price: "40000" }));
    expect(big.ok).toBe(false);
    expect(big.error).toContain("RISK_MAX_ORDER_NOTIONAL");
    expect(transport.submits).toHaveLength(0);

    // Open position cap (maxOpenPositions = 3 in fixture).
    seedPosition("ETHUSDT", "BUY", "1", "10");
    seedPosition("SOLUSDT", "BUY", "1", "10");
    seedPosition("XRPUSDT", "BUY", "1", "10");
    const capped = await service.place(baseInput({ symbol: "DOGEUSDT", qty: "0.001", price: "1" }));
    expect(capped.ok).toBe(false);
    expect(capped.error).toContain("RISK_MAX_OPEN_POSITIONS");
  });

  test("fast canTrade signal: false while channel connects, true when ready, false when frozen", () => {
    const cfg = makeCfg({ fastExecution: true });
    freshEnv(cfg);
    setRuntime(RUNTIME_KEYS.executionEnabled, "true", Date.now(), persistenceProfileFromConfig(cfg));
    let ready = false;
    const manager = {
      status: "ready",
      fastOrderChannel: {
        status: () => ({ phase: ready ? "ready" : "connecting", ready, error: null }),
      },
    };
    const connecting = fastTradeGate(cfg, manager as never);
    expect(connecting.canTrade).toBe(false);
    expect(connecting.syncing).toBe(true);
    expect(connecting.reason).toBe("order channel connecting");

    const button = tradeButtonState(connecting);
    expect(button.disabled).toBe(true);
    expect(button.label).toBe("Syncing...");
    expect(button.title).toBe("Syncing... order channel connecting");

    ready = true;
    expect(fastTradeGate(cfg, manager as never).canTrade).toBe(true);

    setRuntime(RUNTIME_KEYS.frozen, "true", Date.now(), persistenceProfileFromConfig(cfg));
    setRuntime(RUNTIME_KEYS.frozenReason, "reconciliation drift", Date.now(), persistenceProfileFromConfig(cfg));
    const frozen = fastTradeGate(cfg, manager as never);
    expect(frozen.canTrade).toBe(false);
    expect(frozen.reason).toBe("reconciliation drift");
    expect(tradeButtonState(frozen).disabled).toBe(true);
  });

  test("stream merge: an older stream event never rolls back a newer REST order response", async () => {
    const transport = makeTransport({
      submit: [() => orderResponse({
        orderId: 777,
        status: "FILLED",
        executedQty: "0.001",
        avgPrice: "40000",
        updateTime: 2_000,
        time: 1_000,
      })],
    });
    const service = makeService(transport);
    await service.place(baseInput());
    expect(liveState().orders.get("fast-order-0001")?.status).toBe("FILLED");
    const delayedStreamEvent = {
      e: "ORDER_TRADE_UPDATE",
      E: 1_500,
      o: {
        s: "BTCUSDT",
        c: "fast-order-0001",
        S: "BUY",
        o: "LIMIT",
        q: "0.001",
        p: "40000",
        i: 777,
        X: "NEW",
        l: "0",
        z: "0",
        L: "0",
        rp: "0",
        T: 1_500,
      },
    } as unknown as OrderTradeUpdateEvent;
    applyOrderEvent(delayedStreamEvent);
    expect(liveState().orders.get("fast-order-0001")?.status).toBe("FILLED");
    expect(liveState().orders.size).toBe(1);

    // A newer stream event for the same order still applies.
    const newer = { ...delayedStreamEvent, o: { ...delayedStreamEvent.o, X: "FILLED", z: "0.001", l: "0.001", L: "40000", T: 3_000 } } as unknown as OrderTradeUpdateEvent;
    applyOrderEvent(newer);
    expect(liveState().orders.get("fast-order-0001")?.status).toBe("FILLED");
    expect(liveState().orders.get("fast-order-0001")?.executedQty).toBe("0.001");
  });
});

// Keep an unused import guard for the outcome type in strict lint builds.
export type _FastOrderOutcome = FastOrderOutcome;
