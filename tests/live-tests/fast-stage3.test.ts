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
  applyAuthoritativePosition,
  beginAuthoritativeRead,
  liveState,
  rememberAlgoOrder,
} from "@/lib/server/binance/state";
import { positionsDto } from "@/lib/server/binance/dto";
import type { BinanceAlgoOrder } from "@/lib/server/binance/types";
import { persistenceProfileFromConfig } from "@/lib/server/profile/context";
import { RUNTIME_KEYS, setRuntime } from "@/lib/server/runtime/flags";
import { protectButtonState } from "@/lib/trading/can-trade";
import { unprotectedSymbols, streamDownWarningDue, STREAM_DOWN_WARN_MS } from "@/lib/trading/fast-safety";
import { freshEnv, makeCfg } from "./helpers";

class TimeoutError extends Error {
  code = "ECONNABORTED";
  constructor() {
    super("timeout of 10000ms exceeded");
  }
}

function apiError(code: number, message: string): unknown {
  return { code, message, body: { code, msg: message } };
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
    closePosition: true,
    createTime: 1_700_000_000_000,
    updateTime: 1_700_000_000_100,
    ...overrides,
  };
}

interface FakeAlgoTransport extends FastAlgoTransport {
  submits: Array<Record<string, unknown>>;
  cancels: Array<Record<string, unknown>>;
  openCalls: number;
  calls: string[];
}

function makeAlgoTransport(opts: {
  submit?: Array<(p: Record<string, unknown>) => unknown>;
  cancel?: Array<(p: Record<string, unknown>) => unknown>;
  open?: Array<() => unknown>;
  lookup?: Array<() => unknown>;
} = {}): FakeAlgoTransport {
  const submits: Array<Record<string, unknown>> = [];
  const cancels: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const submitQ = [...(opts.submit ?? [(p: Record<string, unknown>) => algoAck({
    clientAlgoId: String(p.clientAlgoId),
    orderType: String(p.type),
    triggerPrice: String(p.triggerPrice),
    algoId: 701 + submits.length,
  })])];
  const cancelQ = [...(opts.cancel ?? [() => ({ code: "200", msg: "ok" })])];
  const openQ = [...(opts.open ?? [() => []])];
  const lookupQ = [...(opts.lookup ?? [() => { throw apiError(-2013, "Order does not exist."); }])];
  const run = async (q: Array<(p: Record<string, unknown>) => unknown>, p: Record<string, unknown>) => {
    const fn = q.length > 1 ? q.shift()! : q[0];
    const out = fn(p);
    if (out instanceof Error) throw out;
    return out;
  };
  const runNoArg = async (q: Array<() => unknown>) => {
    const fn = q.length > 1 ? q.shift()! : q[0];
    const out = fn();
    if (out instanceof Error) throw out;
    return out;
  };
  const transport: FakeAlgoTransport = {
    submits,
    cancels,
    openCalls: 0,
    calls,
    async submitNewAlgoOrder(p) {
      submits.push(p);
      calls.push("submit");
      return (await run(submitQ, p)) as FastAlgoResult;
    },
    async cancelAlgoOrder(p) {
      cancels.push(p);
      calls.push("cancel");
      return run(cancelQ, p);
    },
    async getOpenAlgoOrders() {
      transport.openCalls += 1;
      calls.push("open");
      return (await runNoArg(openQ)) as FastAlgoResult[];
    },
    async getAlgoOrder() {
      calls.push("lookup");
      return (await runNoArg(lookupQ)) as FastAlgoResult;
    },
  };
  return transport;
}

function makeService(transport: FakeAlgoTransport) {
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

function seedLong(qty = "0.001", price = "40000") {
  applyAuthoritativePosition("BTCUSDT", qty, beginAuthoritativeRead(), 1_700_000_000_000, {
    entryPrice: price,
    markPrice: price,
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
    closePosition: true,
    reduceOnly: false,
    createTime: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
    ...overrides,
  };
  rememberAlgoOrder(order);
  return order;
}

describe("fast protection stage 3", () => {
  beforeEach(() => {
    freshEnv(makeCfg({ fastExecution: true }));
  });

  test("place TP and SL right after entry: reduce-only algo orders show on the position", async () => {
    const transport = makeAlgoTransport();
    const service = makeService(transport);
    seedLong();
    const res = await service.protect("BTCUSDT", { tpPrice: "42000", slPrice: "38000" });
    expect(res.ok).toBe(true);
    expect(res.tp?.ok).toBe(true);
    expect(res.sl?.ok).toBe(true);
    expect(transport.submits).toHaveLength(2);
    const tp = transport.submits[0];
    const sl = transport.submits[1];
    expect(tp).toMatchObject({
      algoType: "CONDITIONAL", symbol: "BTCUSDT", side: "SELL", type: "TAKE_PROFIT_MARKET",
      triggerPrice: "42000", quantity: "0.001", reduceOnly: "true", workingType: "CONTRACT_PRICE",
    });
    expect(tp.closePosition).toBeUndefined();
    expect(sl).toMatchObject({ type: "STOP_MARKET", triggerPrice: "38000", side: "SELL", quantity: "0.001", reduceOnly: "true" });
    expect(String(tp.clientAlgoId).startsWith("x-AmC1cKnh")).toBe(true);
    expect(liveState().openOrders.size).toBe(2);
    const pos = positionsDto().find((p) => p.symbol === "BTCUSDT");
    expect(pos?.tp).toBe(42000);
    expect(pos?.sl).toBe(38000);
  });

  test("modify/drag: places the NEW order first, waits for ack, then cancels the OLD one", async () => {
    const transport = makeAlgoTransport();
    const service = makeService(transport);
    seedLong();
    seedAlgo();
    const res = await service.protect("BTCUSDT", { tpPrice: "42000" });
    expect(res.ok).toBe(true);
    expect(transport.calls).toEqual(["submit", "cancel"]);
    expect(transport.cancels[0]).toEqual({ clientAlgoId: "x-AmC1cKnh-oldtp" });
    const ids = [...liveState().openOrders.keys()];
    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toBe("x-AmC1cKnh-oldtp");
    expect(liveState().openOrders.get(ids[0])?.stopPrice).toBe("42000");
    expect(liveState().orders.get("x-AmC1cKnh-oldtp")?.status).toBe("CANCELED");
  });

  test("rejected new order keeps the old order and shows the Binance reason", async () => {
    const transport = makeAlgoTransport({
      submit: [() => { throw apiError(-2021, "Order would immediately trigger."); }],
    });
    const service = makeService(transport);
    seedLong();
    seedAlgo();
    const res = await service.protect("BTCUSDT", { tpPrice: "42000" });
    expect(res.ok).toBe(false);
    expect(res.tp?.error).toContain("Binance [-2021] Order would immediately trigger.");
    expect(transport.cancels).toHaveLength(0);
    expect(liveState().openOrders.has("x-AmC1cKnh-oldtp")).toBe(true);
    expect(liveState().orders.get("x-AmC1cKnh-oldtp")?.status).toBe("NEW");
  });

  test("partial success: TP succeeds and SL fails, the working TP is kept", async () => {
    const transport = makeAlgoTransport({
      submit: [
        (p) => algoAck({ clientAlgoId: String(p.clientAlgoId), orderType: String(p.type), triggerPrice: String(p.triggerPrice), algoId: 801 }),
        () => { throw apiError(-2021, "Order would immediately trigger."); },
      ],
    });
    const service = makeService(transport);
    seedLong();
    const res = await service.protect("BTCUSDT", { tpPrice: "42000", slPrice: "38000" });
    expect(res.ok).toBe(false);
    expect(res.tp?.ok).toBe(true);
    expect(res.sl?.ok).toBe(false);
    expect(res.sl?.error).toContain("Binance [-2021]");
    expect(res.error).toContain("Binance [-2021]");
    const open = [...liveState().openOrders.values()];
    expect(open).toHaveLength(1);
    expect(open[0].type).toBe("TAKE_PROFIT_MARKET");
    expect(open[0].stopPrice).toBe("42000");
  });

  test("eventual consistency: an open-orders check is retried briefly instead of failing at once", async () => {
    const transport = makeAlgoTransport({
      open: [() => [], () => [algoAck({ clientAlgoId: "x-AmC1cKnh-new" })]],
    });
    const service = makeService(transport);
    const listed = await service.waitForAlgoListed("BTCUSDT", "x-AmC1cKnh-new", true);
    expect(listed).toBe(true);
    expect(transport.openCalls).toBe(2);
  });

  test("submit timeout looks up by clientAlgoId first; same-id retry only when absent", async () => {
    const absent = makeAlgoTransport({
      submit: [
        () => new TimeoutError(),
        (p) => algoAck({ clientAlgoId: String(p.clientAlgoId), orderType: String(p.type), triggerPrice: String(p.triggerPrice) }),
      ],
      lookup: [() => { throw apiError(-2013, "Order does not exist."); }],
    });
    const serviceA = makeService(absent);
    seedLong();
    const resA = await serviceA.protect("BTCUSDT", { tpPrice: "42000" });
    expect(resA.ok).toBe(true);
    expect(absent.calls).toEqual(["submit", "lookup", "submit"]);
    expect(absent.submits).toHaveLength(2);
    expect(absent.submits[0].clientAlgoId).toBe(absent.submits[1].clientAlgoId);

    const found = makeAlgoTransport({
      submit: [() => new TimeoutError()],
      lookup: [() => algoAck({ clientAlgoId: "x-AmC1cKnh-new" })],
    });
    const serviceB = makeService(found);
    seedLong();
    const resB = await serviceB.protect("BTCUSDT", { tpPrice: "42000" });
    expect(resB.ok).toBe(true);
    expect(found.submits).toHaveLength(1);
    expect(found.calls).toEqual(["submit", "lookup"]);
  });

  test("remove cancels, retries a transient cancel, and confirms the order is gone", async () => {
    const transport = makeAlgoTransport({
      cancel: [
        () => new TimeoutError(),
        () => ({ code: "200", msg: "ok" }),
      ],
      open: [() => [algoAck({ clientAlgoId: "x-AmC1cKnh-oldtp" })], () => []],
    });
    const service = makeService(transport);
    seedLong();
    seedAlgo();
    const res = await service.remove("BTCUSDT");
    expect(res.ok).toBe(true);
    expect(res.canceled).toBe(1);
    expect(transport.cancels).toHaveLength(2);
    expect(liveState().openOrders.size).toBe(0);
  });

  test("close with an algo stop present: close fills first, then the stop is canceled by clientAlgoId", async () => {
    const submits: Array<Record<string, unknown>> = [];
    const cancels: Array<Record<string, unknown>> = [];
    const calls: string[] = [];
    const transport: FastOrderTransport = {
      async submitNewOrder(p) {
        submits.push(p);
        calls.push("submit");
        return {
          orderId: 950, clientOrderId: String(p.newClientOrderId), symbol: "BTCUSDT",
          side: "SELL", type: "MARKET", status: "FILLED", origQty: "0.001",
          executedQty: "0.001", avgPrice: "40100", reduceOnly: true, closePosition: false,
          time: 1, updateTime: 2,
        };
      },
      async cancelOrder() {
        calls.push("cancelOrder");
        return { orderId: 0, clientOrderId: "", symbol: "BTCUSDT", side: "SELL", type: "STOP_MARKET", status: "CANCELED", price: "0", stopPrice: "0", origQty: "0", executedQty: "0", avgPrice: "0", time: 0, updateTime: 0 } as never;
      },
      async getOrder() {
        throw apiError(-2013, "Order does not exist.");
      },
      async cancelAlgoOrder(p) {
        cancels.push(p);
        calls.push("cancelAlgo");
        return { code: "200", msg: "ok" };
      },
    };
    const cfg = freshEnv(makeCfg({ fastExecution: true }));
    const service = new FastOrderService({
      cfg,
      profile: persistenceProfileFromConfig(cfg),
      transport,
      now: () => 1_700_000_000_000,
    });
    seedLong();
    seedAlgo({ clientAlgoId: "x-AmC1cKnh-stop", orderType: "STOP_MARKET", triggerPrice: "38000" });
    const res = await service.close("BTCUSDT");
    expect(res.ok).toBe(true);
    expect(res.stopsCanceled).toBe(1);
    expect(calls).toEqual(["submit", "cancelAlgo"]);
    expect(cancels[0]).toEqual({ clientAlgoId: "x-AmC1cKnh-stop" });
    // Close ack leaves a pending fill; the authoritative read makes it flat.
    expect(liveState().pendingFills.has("BTCUSDT")).toBe(true);
    applyAuthoritativePosition("BTCUSDT", "0", beginAuthoritativeRead());
    expect(liveState().positions.has("BTCUSDT")).toBe(false);
    expect(liveState().openOrders.size).toBe(0);
  });

  test("TP/SL handles are disabled with a reason while canTrade is false", () => {
    const connecting = protectButtonState({ fast: true, canTrade: false, syncing: true, reason: "order channel connecting" });
    expect(connecting.disabled).toBe(true);
    expect(connecting.title).toBe("TP/SL disabled: Syncing... order channel connecting");
    const ready = protectButtonState({ fast: true, canTrade: true, syncing: false, reason: null });
    expect(ready.disabled).toBe(false);
    expect(ready.title).toBeUndefined();
  });

  test("stream-down warning: only on the fast path, after 10 s down, with an open position", () => {
    expect(streamDownWarningDue({ fast: true, connected: false, hasPosition: true, downMs: STREAM_DOWN_WARN_MS - 1 })).toBe(false);
    expect(streamDownWarningDue({ fast: true, connected: false, hasPosition: true, downMs: STREAM_DOWN_WARN_MS })).toBe(true);
    expect(streamDownWarningDue({ fast: true, connected: true, hasPosition: true, downMs: 60_000 })).toBe(false);
    expect(streamDownWarningDue({ fast: true, connected: false, hasPosition: false, downMs: 60_000 })).toBe(false);
    expect(streamDownWarningDue({ fast: false, connected: false, hasPosition: true, downMs: 60_000 })).toBe(false);
  });

  test("position without a stop loss is reported as UNPROTECTED", () => {
    expect(unprotectedSymbols([
      { symbol: "BTCUSDT", qty: 0.001, sl: null },
      { symbol: "ETHUSDT", qty: 1, sl: 2000 },
      { symbol: "SOLUSDT", qty: 0, sl: null },
    ])).toEqual(["BTCUSDT"]);
    expect(unprotectedSymbols([{ symbol: "ETHUSDT", qty: 1, sl: 2000 }])).toEqual([]);
  });

  test("no position: protect rejects without touching the exchange", async () => {
    const transport = makeAlgoTransport();
    const service = makeService(transport);
    const res = await service.protect("BTCUSDT", { tpPrice: "42000", slPrice: "38000" });
    expect(res.ok).toBe(false);
    expect(res.tp?.error).toBe("No open position for BTCUSDT");
    expect(res.sl?.error).toBe("No open position for BTCUSDT");
    expect(transport.submits).toHaveLength(0);
  });
});
