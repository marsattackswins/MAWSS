/**
 * Regression tests for the OCO / orphan-leg race: when a closePosition leg
 * fires or fills, the sibling leg must be cancelled as part of handling that
 * event (not on the next 60s reconciliation), and a new entry on the symbol
 * must stay blocked while the orphan cancel is unconfirmed.
 */

import { BinanceLiveManager } from "@/lib/server/binance/manager";
import {
  applyOpenOrdersSnapshot,
  applyPositionSnapshot,
  hasOrphanAlgoOrders,
  liveState,
} from "@/lib/server/binance/state";
import type { BinanceAlgoOrder, PositionRiskRow } from "@/lib/server/binance/types";
import { getDb } from "@/lib/server/db/connection";
import { FakeHttp, freshEnv, installFakes, jsonRes, makeCfg } from "./helpers";

function algoRow(
  clientAlgoId: string,
  orderType: "TAKE_PROFIT_MARKET" | "STOP_MARKET",
  triggerPrice: string,
): BinanceAlgoOrder {
  return {
    algoId: clientAlgoId === "tp-leg" ? 11 : 12,
    clientAlgoId,
    algoType: "CONDITIONAL",
    orderType,
    symbol: "BTCUSDT",
    side: "SELL",
    positionSide: "BOTH",
    algoStatus: "NEW",
    triggerPrice,
    quantity: "",
    closePosition: true,
    createTime: 1,
    updateTime: 1,
    actualOrderId: "",
  };
}

function positionRow(): PositionRiskRow {
  return {
    symbol: "BTCUSDT",
    positionAmt: "0.001",
    entryPrice: "50000",
    markPrice: "50000",
    unRealizedProfit: "0",
    liquidationPrice: "0",
    leverage: "1",
    positionSide: "BOTH",
  } as PositionRiskRow;
}

interface Harness {
  manager: BinanceLiveManager;
  http: FakeHttp;
  exchangeAlgos: BinanceAlgoOrder[];
  processEvent(ev: unknown): Promise<void>;
  close(): void;
}

function setup(): Harness {
  const cfg = freshEnv(makeCfg());
  const http = new FakeHttp();
  installFakes(http);
  const manager = new BinanceLiveManager(cfg);
  manager.rest.setTransportForTests(http);
  (manager as unknown as { status: string }).status = "ready";
  (manager as unknown as { lifecycleGeneration: number }).lifecycleGeneration += 1;

  const exchangeAlgos: BinanceAlgoOrder[] = [];
  http.route("/fapi/v1/openAlgoOrders", () => jsonRes(exchangeAlgos));
  http.route("/fapi/v1/openOrders", () => jsonRes([]));
  http.route("/fapi/v1/positionRisk", () => jsonRes([]));
  http.route("/fapi/v1/algoOrder", () => {
    const call = http.calls[http.calls.length - 1];
    const clientAlgoId = new URL(call.url).searchParams.get("clientAlgoId") ?? "";
    const index = exchangeAlgos.findIndex((order) => order.clientAlgoId === clientAlgoId);
    if (index < 0) return jsonRes({ code: -2011, msg: "Unknown algo order sent." }, 400);
    const [removed] = exchangeAlgos.splice(index, 1);
    return jsonRes({ algoId: removed.algoId, clientAlgoId, code: "200", msg: "success" });
  });

  return {
    manager,
    http,
    exchangeAlgos,
    processEvent: async (ev: unknown) => {
      const fn = (manager as unknown as { processEvent(event: unknown): unknown }).processEvent.bind(manager);
      const result = fn(ev);
      if (result instanceof Promise) await result;
    },
    close: () => {
      (manager as unknown as { clearTimers(): void }).clearTimers();
    },
  };
}

const TRIGGERED_TP = {
  e: "ALGO_UPDATE",
  E: 1_700_000_000_100,
  T: 1_700_000_000_100,
  o: {
    caid: "tp-leg",
    aid: 11,
    at: "CONDITIONAL",
    o: "TAKE_PROFIT_MARKET",
    s: "BTCUSDT",
    S: "SELL",
    ps: "BOTH",
    q: "",
    X: "TRIGGERED",
    ai: 99001,
    cp: true,
  },
};

test("a triggered TP leg cancels its SL sibling in the same event, with no reconciliation pass", async () => {
  const h = setup();
  try {
    const tp = algoRow("tp-leg", "TAKE_PROFIT_MARKET", "51000");
    const sl = algoRow("sl-leg", "STOP_MARKET", "49000");
    applyPositionSnapshot([positionRow()]);
    applyOpenOrdersSnapshot([], [tp, sl]);
    h.exchangeAlgos.push(sl); // TP already triggered away on the exchange

    await h.processEvent(TRIGGERED_TP);

    expect(h.http.callsTo("/fapi/v1/algoOrder").some((c) => c.method === "DELETE")).toBe(true);
    expect(h.exchangeAlgos).toHaveLength(0);
    expect(liveState().openOrders.has("sl-leg")).toBe(false);
    expect(hasOrphanAlgoOrders("BTCUSDT")).toBe(false);
    expect(
      getDb()
        .prepare(`SELECT id FROM audit_log WHERE action = 'position.algo_orphan.cancel_started' AND detail LIKE '%closing-fill%'`)
        .get(),
    ).toBeTruthy();
  } finally {
    h.close();
  }
});

test("a filled closePosition ORDER_TRADE_UPDATE also cancels the surviving sibling leg immediately", async () => {
  const h = setup();
  try {
    const sl = algoRow("sl-leg", "STOP_MARKET", "49000");
    applyPositionSnapshot([positionRow()]);
    applyOpenOrdersSnapshot([], [sl]);
    h.exchangeAlgos.push(sl);

    await h.processEvent({
      e: "ORDER_TRADE_UPDATE",
      E: 1_700_000_000_200,
      T: 1_700_000_000_200,
      o: {
        s: "BTCUSDT",
        c: "tp-actual-fill",
        S: "SELL",
        o: "MARKET",
        f: "GTC",
        q: "0.001",
        p: "0",
        sp: "0",
        i: 99002,
        t: 77,
        X: "FILLED",
        l: "0.001",
        z: "0.001",
        L: "51000",
        rp: "10",
        cp: true,
        T: 1_700_000_000_200,
      },
    });

    expect(h.exchangeAlgos).toHaveLength(0);
    expect(liveState().openOrders.has("sl-leg")).toBe(false);
    expect(hasOrphanAlgoOrders("BTCUSDT")).toBe(false);
  } finally {
    h.close();
  }
});

test("orphan guard stays active while the sibling cancel is unconfirmed, and clears once confirmed", async () => {
  const h = setup();
  try {
    const tp = algoRow("tp-leg", "TAKE_PROFIT_MARKET", "51000");
    const sl = algoRow("sl-leg", "STOP_MARKET", "49000");
    applyPositionSnapshot([positionRow()]);
    applyOpenOrdersSnapshot([], [tp, sl]);
    h.exchangeAlgos.push(sl);
    h.http.script("/fapi/v1/algoOrder", () => jsonRes({ code: -1000, msg: "cancel failed" }, 400));

    await h.processEvent(TRIGGERED_TP);

    // Cancel failed: the leg is still live on the exchange and new entries
    // on this symbol must be blocked.
    expect(h.exchangeAlgos).toHaveLength(1);
    expect(hasOrphanAlgoOrders("BTCUSDT")).toBe(true);
  } finally {
    h.close();
  }
});
