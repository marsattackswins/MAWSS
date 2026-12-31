import { describe, test, expect, beforeEach } from "@jest/globals";

import {
  FastProtectionService,
  type FastAlgoResult,
  type FastAlgoTransport,
} from "@/lib/server/binance/fast/protection-service";
import {
  FastOrderService,
  type FastOrderTransport,
} from "@/lib/server/binance/fast/order-service";
import {
  applyAccountEvent,
  applyAlgoOrderEvent,
  applyAuthoritativeAlgoOrders,
  applyAuthoritativeOpenOrders,
  applyAuthoritativePosition,
  applyFastFill,
  applyOrderEvent,
  applyPositionSnapshot,
  beginAuthoritativeRead,
  clearLiveState,
  liveState,
  markOrderCanceledLocally,
  noteStateMismatch,
  rememberAlgoOrder,
  rememberOrder,
  stateMismatchEntries,
} from "@/lib/server/binance/state";
import { positionsDto } from "@/lib/server/binance/dto";
import type {
  AccountUpdateEvent,
  BinanceAlgoOrder,
  BinanceOrder,
  OrderTradeUpdateEvent,
  PositionRiskRow,
} from "@/lib/server/binance/types";
import { persistenceProfileFromConfig } from "@/lib/server/profile/context";
import { RUNTIME_KEYS, setRuntime } from "@/lib/server/runtime/flags";
import { syncWarningSymbols, unprotectedSymbols } from "@/lib/trading/fast-safety";
import { freshEnv, makeCfg } from "./helpers";

function accountEvent(E: number, amount: string, symbol = "BTCUSDT"): AccountUpdateEvent {
  return {
    e: "ACCOUNT_UPDATE",
    E,
    T: E,
    a: {
      m: "ORDER",
      B: [{ a: "USDT", wb: "1000", cw: "1000", bc: "0" }],
      P: [{ s: symbol, pa: amount, ep: "40000", up: "0", ps: "BOTH" }],
    },
  } as unknown as AccountUpdateEvent;
}

function positionRow(symbol: string, amount: string, price = "40000"): PositionRiskRow {
  return {
    symbol,
    positionAmt: amount,
    entryPrice: price,
    markPrice: price,
    unRealizedProfit: "0",
    leverage: "10",
    liquidationPrice: "0",
    notional: "0",
  } as unknown as PositionRiskRow;
}

function orderTradeEvent(
  clientOrderId: string,
  status: string,
  overrides: { T?: number; execQty?: string; orderId?: number; symbol?: string } = {},
): OrderTradeUpdateEvent {
  const T = overrides.T ?? 1_700_000_000_000;
  return {
    e: "ORDER_TRADE_UPDATE",
    E: T,
    o: {
      s: overrides.symbol ?? "BTCUSDT",
      c: clientOrderId,
      S: "BUY",
      o: "LIMIT",
      q: "0.001",
      p: "40000",
      i: overrides.orderId ?? 501,
      X: status,
      l: "0",
      z: overrides.execQty ?? "0",
      L: "0",
      rp: "0",
      T,
    },
  } as unknown as OrderTradeUpdateEvent;
}

function binaryOrder(overrides: Partial<BinanceOrder> = {}): BinanceOrder {
  return {
    orderId: 501,
    clientOrderId: "limit-order-0001",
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
    updateTime: 1_700_000_000_000,
    ...overrides,
  };
}

function algoAck(overrides: Partial<FastAlgoResult> = {}): FastAlgoResult {
  return {
    algoId: 701,
    clientAlgoId: "x-AmC1cKnh-new",
    algoStatus: "NEW",
    orderType: "TAKE_PROFIT_MARKET",
    symbol: "BTCUSDT",
    side: "SELL",
    triggerPrice: "42000",
    closePosition: false,
    reduceOnly: true,
    quantity: "0.002",
    createTime: 1_700_000_000_000,
    updateTime: 1_700_000_000_100,
    ...overrides,
  };
}

interface FakeAlgoTransport extends FastAlgoTransport {
  submits: Array<Record<string, unknown>>;
  cancels: Array<Record<string, unknown>>;
  positionReads: number;
}

function makeAlgoTransport(opts: { positions?: () => Array<{ symbol: string; positionAmt: string }> } = {}): FakeAlgoTransport {
  const submits: Array<Record<string, unknown>> = [];
  const cancels: Array<Record<string, unknown>> = [];
  const transport: FakeAlgoTransport = {
    submits,
    cancels,
    positionReads: 0,
    async submitNewAlgoOrder(p) {
      submits.push(p);
      return algoAck({
        clientAlgoId: String(p.clientAlgoId),
        orderType: String(p.type),
        triggerPrice: String(p.triggerPrice),
        side: p.side as "BUY" | "SELL",
        quantity: String(p.quantity),
        algoId: 800 + submits.length,
      });
    },
    async cancelAlgoOrder(p) {
      cancels.push(p);
      return { code: "200", msg: "ok" };
    },
    async getOpenAlgoOrders() {
      return [];
    },
    ...(opts.positions
      ? {
          async getPositionsV3(params?: { symbol?: string }) {
            transport.positionReads += 1;
            const rows = opts.positions!();
            return params?.symbol ? rows.filter((r) => r.symbol === params.symbol) : rows;
          },
        }
      : {}),
  };
  return transport;
}

function makeProtectionService(transport: FakeAlgoTransport) {
  const cfg = freshEnv(makeCfg({ fastExecution: true }));
  setRuntime(RUNTIME_KEYS.executionEnabled, "true", Date.now(), persistenceProfileFromConfig(cfg));
  return new FastProtectionService({
    cfg,
    profile: persistenceProfileFromConfig(cfg),
    transport,
    now: () => 1_700_000_000_000,
    sleep: async () => undefined,
  });
}

function seedAlgo(overrides: Partial<BinanceAlgoOrder> = {}): BinanceAlgoOrder {
  const order: BinanceAlgoOrder = {
    algoId: 600,
    clientAlgoId: "x-AmC1cKnh-oldtp",
    algoType: "CONDITIONAL",
    orderType: "TAKE_PROFIT_MARKET",
    symbol: "BTCUSDT",
    side: "SELL",
    algoStatus: "NEW",
    triggerPrice: "41000",
    price: "0",
    quantity: "0.002",
    closePosition: false,
    reduceOnly: true,
    createTime: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
    ...overrides,
  };
  rememberAlgoOrder(order);
  return order;
}

describe("position sync (single source of truth)", () => {
  beforeEach(() => {
    clearLiveState();
    freshEnv(makeCfg({ fastExecution: true }));
  });

  test("stream event arriving BEFORE the REST read starts: the read covers it and wins", () => {
    applyAccountEvent(accountEvent(5000, "0.003"));
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.003");
    // Read starts after the event arrived, exchange still reports 0.002.
    const readSeq = beginAuthoritativeRead();
    applyPositionSnapshot([positionRow("BTCUSDT", "0.002")], 6000, readSeq);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.002");
  });

  test("stream event arriving AFTER the REST read started: the read does not overwrite it", () => {
    const readSeq = beginAuthoritativeRead();
    // Stream event arrives while the read is in flight.
    applyAccountEvent(accountEvent(6000, "0.005"));
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.005");
    // The read (older snapshot) completes and must not roll it back.
    applyPositionSnapshot([positionRow("BTCUSDT", "0.003")], 6000, readSeq);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.005");
  });

  test("stream event arriving AFTER the REST read applied: it is newer and applies", () => {
    const readSeq = beginAuthoritativeRead();
    applyPositionSnapshot([positionRow("BTCUSDT", "0.002")], 6000, readSeq);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.002");
    applyAccountEvent(accountEvent(6000, "0.005"));
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.005");
  });

  test("delayed stream event that arrived before the read start is skipped (REST wins)", () => {
    const readSeq = beginAuthoritativeRead();
    applyPositionSnapshot([positionRow("BTCUSDT", "0.002")], 6000, readSeq);
    // Simulates an event that arrived before the read started (lower sequence).
    applyAccountEvent(accountEvent(4000, "0.001"), readSeq - 1);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.002");
  });

  test("duplicated stream event applies the same absolute amount: no double count", () => {
    applyAccountEvent(accountEvent(6000, "0.003"));
    applyAccountEvent(accountEvent(6000, "0.003"));
    applyAccountEvent(accountEvent(6000, "0.003"));
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.003");
  });

  test("stale authoritative read completing after a newer read is ignored", () => {
    const newer = beginAuthoritativeRead();
    applyPositionSnapshot([positionRow("BTCUSDT", "0.004")], 7000, newer);
    const older = newer - 1;
    applyPositionSnapshot([positionRow("BTCUSDT", "0.002")], 7000, older);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.004");
  });

  test("out-of-order stream events: an event delivered after a covering read is skipped", () => {
    const readSeq = beginAuthoritativeRead();
    applyPositionSnapshot([positionRow("BTCUSDT", "0.003")], 7000, readSeq);
    // Out-of-order old event arrived before the read: sequence below the read.
    applyAccountEvent(accountEvent(5000, "0.001"), readSeq - 1);
    applyAccountEvent(accountEvent(5500, "0.002"), readSeq - 1);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.003");
  });

  test("fast fill never writes the confirmed position; a read clears the pending marker", () => {
    applyFastFill("BTCUSDT", "BUY", "0.002", "40000", 5000, 5000, 901);
    expect(liveState().positions.has("BTCUSDT")).toBe(false);
    expect(liveState().pendingFills.get("BTCUSDT")?.map((f) => f.qty)).toEqual(["0.002"]);
    const readSeq = beginAuthoritativeRead();
    applyPositionSnapshot([positionRow("BTCUSDT", "0.002")], 6000, readSeq);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.002");
    expect(liveState().pendingFills.has("BTCUSDT")).toBe(false);
    // A pending fill recorded after this read stays pending until a newer read.
    applyFastFill("BTCUSDT", "BUY", "0.001", "40000", 6000, 6000, 902);
    expect(liveState().pendingFills.has("BTCUSDT")).toBe(true);
    const second = beginAuthoritativeRead();
    applyPositionSnapshot([positionRow("BTCUSDT", "0.003")], 7000, second);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.003");
    expect(liveState().pendingFills.has("BTCUSDT")).toBe(false);
  });

  test("scale-in then immediate stop resize: fresh exchange qty, new legs first, old cancelled", async () => {
    // The authoritative refresh after the scale-in updated the local position
    // to 0.004 while the cached legs still have the old 0.002.
    const transport = makeAlgoTransport({ positions: () => [{ symbol: "BTCUSDT", positionAmt: "0.004" }] });
    const service = makeProtectionService(transport);
    applyAuthoritativePosition("BTCUSDT", "0.004", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldtp", quantity: "0.002", triggerPrice: "41000" });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldsl", orderType: "STOP_MARKET", quantity: "0.002", triggerPrice: "39000" });
    const res = await service.resizePosition("BTCUSDT");
    expect(res.ok).toBe(true);
    expect(transport.positionReads).toBe(1);
    // Fresh read updated the local confirmed position.
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.004");
    expect(transport.submits).toHaveLength(2);
    expect(transport.submits.every((p) => p.quantity === "0.004")).toBe(true);
    // Old legs cancelled only after the new ones were acknowledged.
    expect(transport.cancels.map((c) => c.clientAlgoId).sort()).toEqual(["x-AmC1cKnh-oldsl", "x-AmC1cKnh-oldtp"]);
    const open = [...liveState().openOrders.values()].filter((o) => o.symbol === "BTCUSDT");
    expect(open).toHaveLength(2);
    expect(open.every((o) => o.origQty === "0.004")).toBe(true);
  });

  test("partial close then stop resize: legs follow the exchange quantity down", async () => {
    const transport = makeAlgoTransport({ positions: () => [{ symbol: "BTCUSDT", positionAmt: "0.001" }] });
    const service = makeProtectionService(transport);
    applyAuthoritativePosition("BTCUSDT", "0.001", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldtp", quantity: "0.002", triggerPrice: "41000" });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldsl", orderType: "STOP_MARKET", quantity: "0.002", triggerPrice: "39000" });
    const res = await service.resizePosition("BTCUSDT");
    expect(res.ok).toBe(true);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.001");
    expect(transport.submits).toHaveLength(2);
    expect(transport.submits.every((p) => p.quantity === "0.001")).toBe(true);
    expect(transport.cancels).toHaveLength(2);
  });

  test("resize is a local no-op when cached legs already match: no exchange read", async () => {
    const transport = makeAlgoTransport({ positions: () => [{ symbol: "BTCUSDT", positionAmt: "0.002" }] });
    const service = makeProtectionService(transport);
    applyAuthoritativePosition("BTCUSDT", "0.002", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-tp", quantity: "0.002" });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-sl", orderType: "STOP_MARKET", quantity: "0.002", triggerPrice: "39000" });
    const res = await service.resizePosition("BTCUSDT");
    expect(res.ok).toBe(true);
    expect(res.resized).toEqual([]);
    expect(transport.positionReads).toBe(0);
    expect(transport.submits).toHaveLength(0);
    expect(transport.cancels).toHaveLength(0);
  });

  test("flat position with stops pending: the fresh read says flat -> stops cancelled, nothing placed", async () => {
    const transport = makeAlgoTransport({ positions: () => [] });
    const service = makeProtectionService(transport);
    // Local cache still thinks the position is open (0.002) and legs exist.
    applyAuthoritativePosition("BTCUSDT", "0.002", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldtp", quantity: "0.002", triggerPrice: "41000" });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldsl", orderType: "STOP_MARKET", quantity: "0.002", triggerPrice: "39000" });
    // protect: exchange says flat -> reject and cancel leftover legs.
    const res = await service.protect("BTCUSDT", { tpPrice: "42000", slPrice: "38000" });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("No open position for BTCUSDT");
    expect(transport.submits).toHaveLength(0);
    expect(transport.cancels.map((c) => c.clientAlgoId).sort()).toEqual(["x-AmC1cKnh-oldsl", "x-AmC1cKnh-oldtp"]);
    expect(liveState().positions.has("BTCUSDT")).toBe(false);
    expect([...liveState().openOrders.values()].filter((o) => o.symbol === "BTCUSDT")).toHaveLength(0);
  });

  test("resize with a flat exchange position cancels the legs instead of placing", async () => {
    const transport = makeAlgoTransport({ positions: () => [{ symbol: "BTCUSDT", positionAmt: "0" }] });
    const service = makeProtectionService(transport);
    applyAuthoritativePosition("BTCUSDT", "0.002", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    // Force a local mismatch (leg qty differs from the local position) so it reads fresh.
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldtp", quantity: "0.001", triggerPrice: "41000" });
    const res = await service.resizePosition("BTCUSDT");
    expect(res.ok).toBe(true);
    expect(transport.submits).toHaveLength(0);
    expect(transport.cancels).toHaveLength(1);
    expect(liveState().positions.has("BTCUSDT")).toBe(false);
  });

  test("protect reads the fresh exchange quantity before placing legs", async () => {
    const transport = makeAlgoTransport({ positions: () => [{ symbol: "BTCUSDT", positionAmt: "0.003" }] });
    const service = makeProtectionService(transport);
    // Local cache says 0.002; exchange has 0.003.
    applyAuthoritativePosition("BTCUSDT", "0.002", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    const res = await service.protect("BTCUSDT", { tpPrice: "42000", slPrice: "38000" });
    expect(res.ok).toBe(true);
    expect(transport.submits).toHaveLength(2);
    expect(transport.submits.every((p) => p.quantity === "0.003")).toBe(true);
    expect(liveState().positions.get("BTCUSDT")?.qty).toBe("0.003");
  });

  test("cancelled limit order: ack removes it, a stale stream event cannot reopen it, the read confirms", async () => {
    const submits: Array<Record<string, unknown>> = [];
    const transport: FastOrderTransport = {
      async submitNewOrder(p) {
        submits.push(p);
        return {
          orderId: 501, clientOrderId: String(p.newClientOrderId), symbol: "BTCUSDT", side: "BUY",
          type: "LIMIT", status: "NEW", price: "40000", origQty: "0.001", executedQty: "0",
          time: 1_700_000_000_000, updateTime: 1_700_000_000_000,
        };
      },
      async cancelOrder() {
        return {
          orderId: 501, clientOrderId: "limit-order-0001", symbol: "BTCUSDT", side: "BUY",
          type: "LIMIT", status: "CANCELED", price: "40000", origQty: "0.001", executedQty: "0",
          time: 1_700_000_000_000, updateTime: 1_700_000_000_000,
        } as never;
      },
      async getOrder() {
        throw { code: -2013, message: "Order does not exist." };
      },
    };
    const cfg = freshEnv(makeCfg({ fastExecution: true }));
    const service = new FastOrderService({
      cfg,
      profile: persistenceProfileFromConfig(cfg),
      transport,
      getCachedPrice: () => "40000",
      now: () => 1_700_000_000_000,
    });
    const placed = await service.place({
      symbol: "BTCUSDT", side: "BUY", type: "LIMIT", qty: "0.001", price: "40000", clientOrderId: "limit-order-0001",
    });
    expect(placed.ok).toBe(true);
    expect(liveState().openOrders.has("limit-order-0001")).toBe(true);

    const canceled = await service.cancel("limit-order-0001", "BTCUSDT");
    expect(canceled.ok).toBe(true);
    expect(liveState().openOrders.has("limit-order-0001")).toBe(false);
    expect(liveState().orders.get("limit-order-0001")?.status).toBe("CANCELED");

    // Stale stream status (working) with a newer exchange timestamp.
    applyOrderEvent(orderTradeEvent("limit-order-0001", "NEW", { T: 9_999_999_999_999 }));
    expect(liveState().orders.get("limit-order-0001")?.status).toBe("CANCELED");
    expect(liveState().openOrders.has("limit-order-0001")).toBe(false);

    // Authoritative open-orders read (exchange: empty) confirms the removal.
    const readSeq = beginAuthoritativeRead();
    applyAuthoritativeOpenOrders([], readSeq);
    expect(liveState().openOrders.size).toBe(0);
    expect(liveState().orders.get("limit-order-0001")?.status).toBe("CANCELED");

    // A stream NEW event that arrived before the read started is covered: REST wins.
    applyOrderEvent(orderTradeEvent("limit-order-0001", "NEW", { T: 9_999_999_999_999 }), new Set(), readSeq - 1);
    expect(liveState().orders.get("limit-order-0001")?.status).toBe("CANCELED");
    expect(liveState().openOrders.size).toBe(0);
  });

  test("authoritative read removes an order the exchange no longer lists and keeps listed ones", () => {
    rememberOrder(binaryOrder({ clientOrderId: "gone-order-0001" }));
    rememberOrder(binaryOrder({ clientOrderId: "kept-order-0001", orderId: 502 }));
    expect(liveState().openOrders.size).toBe(2);
    const readSeq = beginAuthoritativeRead();
    applyAuthoritativeOpenOrders([binaryOrder({ clientOrderId: "kept-order-0001", orderId: 502 })], readSeq);
    expect(liveState().openOrders.has("gone-order-0001")).toBe(false);
    expect(liveState().openOrders.has("kept-order-0001")).toBe(true);
    expect(liveState().orders.get("gone-order-0001")?.status).toBe("CANCELED");
    // A stream working event older than the read is skipped.
    applyOrderEvent(orderTradeEvent("gone-order-0001", "NEW"), new Set(), readSeq - 1);
    expect(liveState().openOrders.has("gone-order-0001")).toBe(false);
  });

  test("algo legs: stream event older than the authoritative algo read is skipped", () => {
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-leg", quantity: "0.001" });
    const readSeq = beginAuthoritativeRead();
    applyAuthoritativeAlgoOrders("BTCUSDT", [algoAck({ clientAlgoId: "x-AmC1cKnh-leg", quantity: "0.002" }) as unknown as BinanceAlgoOrder], readSeq);
    expect(liveState().openOrders.get("x-AmC1cKnh-leg")?.origQty).toBe("0.002");
    // Stale ALGO_UPDATE with the old quantity, arrived before the read.
    const staleEvent = {
      e: "ALGO_UPDATE",
      E: 5000,
      T: 5000,
      o: { caid: "x-AmC1cKnh-leg", s: "BTCUSDT", S: "SELL", X: "NEW", q: "0.001", triggerPrice: "41000", o: "TAKE_PROFIT_MARKET" },
    } as never;
    // arrivalSeq readSeq - 1 -> skipped by the algo watermark.
    expect(applyAlgoOrderEvent(staleEvent, readSeq - 1)).toBeTruthy();
    expect(liveState().openOrders.get("x-AmC1cKnh-leg")?.origQty).toBe("0.002");
  });

  test("safety: 3 s disagreement warning helper, and SL with a wrong quantity is unprotected", () => {
    const now = 10_000;
    expect(syncWarningSymbols([{ symbol: "BTCUSDT", since: now - 2_999 }], now)).toEqual([]);
    expect(syncWarningSymbols([{ symbol: "BTCUSDT", since: now - 3_000 }], now)).toEqual(["BTCUSDT"]);
    expect(syncWarningSymbols(undefined, now)).toEqual([]);

    noteStateMismatch("ETHUSDT", now - 4_000);
    expect(stateMismatchEntries()).toEqual([{ symbol: "ETHUSDT", since: now - 4_000 }]);

    expect(unprotectedSymbols([{ symbol: "BTCUSDT", qty: 0.002, sl: 39000, slQtyMatch: false }])).toEqual(["BTCUSDT"]);
    expect(unprotectedSymbols([{ symbol: "BTCUSDT", qty: 0.002, sl: 39000, slQtyMatch: true }])).toEqual([]);
    expect(unprotectedSymbols([{ symbol: "BTCUSDT", qty: 0.002, sl: null }])).toEqual(["BTCUSDT"]);
  });

  test("positionsDto marks an SL leg with a different quantity as slQtyMatch=false", () => {
    applyAuthoritativePosition("BTCUSDT", "0.004", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldsl", orderType: "STOP_MARKET", quantity: "0.002", triggerPrice: "39000" });
    const dto = positionsDto().find((p) => p.symbol === "BTCUSDT");
    expect(dto?.sl).toBe(39000);
    expect(dto?.slQtyMatch).toBe(false);
    expect(unprotectedSymbols([{ symbol: dto!.symbol, qty: dto!.qty, sl: dto!.sl, slQtyMatch: dto!.slQtyMatch }])).toEqual(["BTCUSDT"]);
  });

  test("stale algo read started before a local ack never wipes the new legs; the next read applies", () => {
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-oldtp", quantity: "0.002" });
    // A read starts (it still sees only the old leg at the exchange).
    const staleRead = beginAuthoritativeRead();
    // While it is in flight, the app places a new leg and cancels the old one.
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-newtp", quantity: "0.004" });
    markOrderCanceledLocally("x-AmC1cKnh-oldtp");
    // The stale read returns the pre-change list: it must not apply.
    applyAuthoritativeAlgoOrders(
      "BTCUSDT",
      [algoAck({ clientAlgoId: "x-AmC1cKnh-oldtp", quantity: "0.002" }) as unknown as BinanceAlgoOrder],
      staleRead,
    );
    expect(liveState().openOrders.get("x-AmC1cKnh-newtp")?.origQty).toBe("0.004");
    expect(liveState().openOrders.has("x-AmC1cKnh-oldtp")).toBe(false);
    // A read that started after the ack confirms the exchange truth.
    const freshRead = beginAuthoritativeRead();
    applyAuthoritativeAlgoOrders(
      "BTCUSDT",
      [algoAck({ clientAlgoId: "x-AmC1cKnh-newtp", quantity: "0.004" }) as unknown as BinanceAlgoOrder],
      freshRead,
    );
    expect([...liveState().openOrders.keys()]).toEqual(["x-AmC1cKnh-newtp"]);
  });

  test("stale open-orders read started before a cancel ack does not re-add the cancelled order", () => {
    rememberOrder(binaryOrder({ clientOrderId: "limit-order-0003" }));
    const staleRead = beginAuthoritativeRead();
    markOrderCanceledLocally("limit-order-0003");
    // Stale read still lists the order (exchange snapshot from before the cancel).
    applyAuthoritativeOpenOrders([binaryOrder({ clientOrderId: "limit-order-0003" })], staleRead);
    expect(liveState().openOrders.has("limit-order-0003")).toBe(false);
    expect(liveState().orders.get("limit-order-0003")?.status).toBe("CANCELED");
    // The next read confirms: exchange is empty.
    applyAuthoritativeOpenOrders([], beginAuthoritativeRead());
    expect(liveState().openOrders.size).toBe(0);
  });

  test("-1021 on a fast order submit resyncs the clock and retries once with the same id", async () => {
    let submits = 0;
    const transport: FastOrderTransport = {
      async submitNewOrder(p) {
        submits += 1;
        if (submits === 1) throw { code: -1021, message: "Timestamp for this request was 1000ms ahead of the server's time." };
        return {
          orderId: 601, clientOrderId: String(p.newClientOrderId), symbol: "BTCUSDT", side: "BUY",
          type: "LIMIT", status: "NEW", price: "40000", origQty: "0.001", executedQty: "0",
          time: 1_700_000_000_000, updateTime: 1_700_000_000_000,
        };
      },
      async cancelOrder() { throw new Error("not used"); },
      async getOrder() { throw { code: -2013, message: "Order does not exist." }; },
    };
    const cfg = freshEnv(makeCfg({ fastExecution: true }));
    let resyncs = 0;
    const service = new FastOrderService({
      cfg,
      profile: persistenceProfileFromConfig(cfg),
      transport,
      getCachedPrice: () => "40000",
      now: () => 1_700_000_000_000,
      onClockSkew: async () => { resyncs += 1; },
    });
    const res = await service.place({
      symbol: "BTCUSDT", side: "BUY", type: "LIMIT", qty: "0.001", price: "40000", clientOrderId: "limit-order-0004",
    });
    expect(res.ok).toBe(true);
    expect(submits).toBe(2);
    expect(resyncs).toBe(1);
  });

  test("-1021 on a fast algo submit resyncs the clock and retries once", async () => {
    let submits = 0;
    const calls: string[] = [];
    const transport: FastAlgoTransport = {
      async submitNewAlgoOrder(p) {
        submits += 1;
        calls.push("submit");
        if (submits === 1) throw { code: -1021, message: "Timestamp for this request was 1000ms ahead of the server's time." };
        return algoAck({ clientAlgoId: String(p.clientAlgoId), orderType: String(p.type), triggerPrice: String(p.triggerPrice), quantity: String(p.quantity) });
      },
      async cancelAlgoOrder() { return { code: "200" }; },
    };
    const cfg = freshEnv(makeCfg({ fastExecution: true }));
    let resyncs = 0;
    const service = new FastProtectionService({
      cfg,
      profile: persistenceProfileFromConfig(cfg),
      transport,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      onClockSkew: async () => { resyncs += 1; },
    });
    applyAuthoritativePosition("BTCUSDT", "0.002", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    const res = await service.protect("BTCUSDT", { tpPrice: "42000" });
    expect(res.ok).toBe(true);
    expect(submits).toBe(2);
    expect(resyncs).toBe(1);
    expect(calls).toEqual(["submit", "submit"]);
  });

  test("sweepOrphans restores local algo legs from its full algo read for an open position", async () => {
    const transport = makeAlgoTransport({
      positions: () => [{ symbol: "BTCUSDT", positionAmt: "0.004" }],
    });
    // Exchange lists two legs; local cache lost them.
    (transport as unknown as { getOpenAlgoOrders: () => Promise<unknown> }).getOpenAlgoOrders = async () => [
      { clientAlgoId: "x-AmC1cKnh-legtp", symbol: "BTCUSDT", side: "SELL", orderType: "TAKE_PROFIT_MARKET", quantity: "0.004", triggerPrice: "42000", algoStatus: "NEW", algoId: 1, reduceOnly: true, closePosition: false, createTime: 1, updateTime: 1 },
      { clientAlgoId: "x-AmC1cKnh-legsl", symbol: "BTCUSDT", side: "SELL", orderType: "STOP_MARKET", quantity: "0.004", triggerPrice: "38000", algoStatus: "NEW", algoId: 2, reduceOnly: true, closePosition: false, createTime: 1, updateTime: 1 },
    ];
    const service = makeProtectionService(transport);
    applyAuthoritativePosition("BTCUSDT", "0.004", beginAuthoritativeRead(), 1_700_000_000_000, {
      entryPrice: "40000",
      markPrice: "40000",
    });
    expect([...liveState().openOrders.values()].filter((o) => o.kind === "algo")).toHaveLength(0);
    const res = await service.sweepOrphans();
    expect(res.ok).toBe(true);
    const legs = [...liveState().openOrders.values()].filter((o) => o.symbol === "BTCUSDT" && o.kind === "algo");
    expect(legs).toHaveLength(2);
    expect(transport.cancels).toHaveLength(0);
  });

  test("markOrderCanceledLocally drops the order from openOrders", () => {
    rememberOrder(binaryOrder({ clientOrderId: "limit-order-0002" }));
    expect(liveState().openOrders.has("limit-order-0002")).toBe(true);
    markOrderCanceledLocally("limit-order-0002");
    expect(liveState().openOrders.has("limit-order-0002")).toBe(false);
    expect(liveState().orders.get("limit-order-0002")?.status).toBe("CANCELED");
  });
});
