/**
 * Exit-mutation retry coverage: cancel, close-position and flatten retry with
 * backoff on transient failures (5xx, timeout, 429), while new order creation
 * is never retried.
 */

import { BinanceApiError, BinanceRestClient } from "@/lib/server/binance/rest";
import { RateLimiter } from "@/lib/server/binance/ratelimit";
import { OrderService } from "@/lib/server/binance/orders";
import { extractConstraints } from "@/lib/server/binance/filters";
import { createIntent, updateIntent } from "@/lib/server/binance/intents";
import { liveState } from "@/lib/server/binance/state";
import { cancelAllAndFlatten, resetEmergencyForTests } from "@/lib/server/binance/emergency";
import { resetMutationQueueForTests } from "@/lib/server/binance/mutation-queue";
import { resetAlertsForTests } from "@/lib/server/alerts/dispatch";
import { RUNTIME_KEYS, setRuntime } from "@/lib/server/runtime/flags";
import { persistenceProfileFromConfig } from "@/lib/server/profile/context";
import { getDb } from "@/lib/server/db/connection";
import { TransportTimeoutError } from "@/lib/server/binance/transport";
import { BTCUSDT_INFO, FakeHttp, freshEnv, installFakes, jsonRes, makeCfg, orderFixture } from "./helpers";

function setup() {
  resetMutationQueueForTests();
  resetEmergencyForTests();
  resetAlertsForTests();
  const base = freshEnv(makeCfg());
  liveState().symbolLeverage.set("BTCUSDT", "1");
  const http = new FakeHttp();
  installFakes(http);
  const profile = persistenceProfileFromConfig(base);
  const rest = new BinanceRestClient(base, new RateLimiter(base.rateInternalPerMin), async () => undefined);
  rest.setTransportForTests(http);
  setRuntime(RUNTIME_KEYS.executionEnabled, "true", Date.now(), profile);
  setRuntime(RUNTIME_KEYS.killSwitch, "false", Date.now(), profile);
  setRuntime(RUNTIME_KEYS.frozen, "false", Date.now(), profile);
  const sleeps: number[] = [];
  const svc = new OrderService({
    cfg: base,
    rest,
    getConstraints: () => extractConstraints(BTCUSDT_INFO),
    getReferencePrice: async () => ({ price: "50000", at: Date.now() }),
    getRiskSnapshot: () => ({
      balanceUsd: 1000,
      grossExposureUsd: 0,
      openOrderCount: 0,
      openPositionCount: 1,
      realizedTodayUsd: 0,
      unrealizedPnlUsd: 0,
      unrealizedPnlFresh: true,
      marginRatio: 0.1,
      marginDataFresh: true,
      liquidationDistancesPct: [20],
    }),
    freeze: () => undefined,
    unfreeze: () => undefined,
    emit: () => undefined,
    sleep: async (ms) => {
      sleeps.push(ms);
      await Promise.resolve();
    },
  });
  http.route("/fapi/v1/openOrders", () => jsonRes([]));
  http.route("/fapi/v1/openAlgoOrders", () => jsonRes([]));
  http.route("/fapi/v1/algoOpenOrders", () => jsonRes([]));
  http.route("/fapi/v2/positionRisk", () =>
    jsonRes([
      {
        symbol: "BTCUSDT",
        positionAmt: "0.001",
        entryPrice: "49000",
        markPrice: "50000",
        unRealizedProfit: "1",
        liquidationPrice: "0",
        leverage: "1",
        positionSide: "BOTH",
      },
    ]),
  );
  return { svc, http, profile, sleeps };
}

const auditExists = (action: string) =>
  !!getDb().prepare(`SELECT id FROM audit_log WHERE action = ?`).get(action);

test("cancel retries a 5xx response and succeeds on the next attempt", async () => {
  const h = setup();
  createIntent(
    { clientOrderId: "retry-cancel-1", clientAlgoId: "retry-cancel-1", kind: "algo", symbol: "BTCUSDT", side: "SELL", type: "STOP_MARKET", qty: "", stopPrice: "45000", reduceOnly: true },
    Date.now(),
    h.profile,
  );
  updateIntent("retry-cancel-1", { status: "SUBMITTED" }, Date.now(), h.profile);
  h.http.script("/fapi/v1/algoOrder", () => jsonRes({ code: -1000, msg: "Internal error" }, 503));
  h.http.route("/fapi/v1/algoOrder", () =>
    jsonRes({ algoId: 7, clientAlgoId: "retry-cancel-1", code: "200", msg: "success" }),
  );

  const result = await h.svc.cancelOrder("retry-cancel-1", "BTCUSDT");

  expect(result.ok).toBe(true);
  expect(h.http.callsTo("/fapi/v1/algoOrder").filter((c) => c.method === "DELETE")).toHaveLength(2);
  expect(h.sleeps.length).toBe(1);
  expect(auditExists("order.cancel.retrying")).toBe(true);
});

test("cancel retries a transport timeout and does not retry a business rejection", async () => {
  const h = setup();
  createIntent(
    { clientOrderId: "retry-cancel-2", clientAlgoId: "retry-cancel-2", kind: "algo", symbol: "BTCUSDT", side: "SELL", type: "STOP_MARKET", qty: "", stopPrice: "45000", reduceOnly: true },
    Date.now(),
    h.profile,
  );
  updateIntent("retry-cancel-2", { status: "SUBMITTED" }, Date.now(), h.profile);
  h.http.script("/fapi/v1/algoOrder", () => new TransportTimeoutError("https://demo-fapi.binance.com/fapi/v1/algoOrder"));
  h.http.route("/fapi/v1/algoOrder", () =>
    jsonRes({ algoId: 8, clientAlgoId: "retry-cancel-2", code: "200", msg: "success" }),
  );

  const ok = await h.svc.cancelOrder("retry-cancel-2", "BTCUSDT");
  expect(ok.ok).toBe(true);
  expect(h.http.callsTo("/fapi/v1/algoOrder").filter((c) => c.method === "DELETE")).toHaveLength(2);

  // A business rejection (-2011 handled as unknown-cancel resolution, use a
  // plain 400 rejection) is not retried.
  createIntent(
    { clientOrderId: "retry-cancel-3", clientAlgoId: "retry-cancel-3", kind: "algo", symbol: "BTCUSDT", side: "SELL", type: "STOP_MARKET", qty: "", stopPrice: "45000", reduceOnly: true },
    Date.now(),
    h.profile,
  );
  updateIntent("retry-cancel-3", { status: "SUBMITTED" }, Date.now(), h.profile);
  h.http.script("/fapi/v1/algoOrder", () => jsonRes({ code: -1000, msg: "bad request" }, 400));
  const callsBefore = h.http.callsTo("/fapi/v1/algoOrder").length;
  const rejected = await h.svc.cancelOrder("retry-cancel-3", "BTCUSDT");
  expect(rejected.ok).toBe(false);
  expect(h.http.callsTo("/fapi/v1/algoOrder").length - callsBefore).toBe(1);
});

test("closePosition retries a transient position-read 503 and then closes", async () => {
  const h = setup();
  liveState().positions.set("BTCUSDT", {
    symbol: "BTCUSDT",
    side: "long",
    qty: "0.001",
    entryPrice: "49000",
    markPrice: "50000",
    unrealizedProfit: "1",
    leverage: "1",
    liquidationPrice: "0",
    notional: "50",
    updatedAt: 1,
  });
  h.http.script("/fapi/v2/positionRisk", () => jsonRes({ code: -1000, msg: "temporarily unavailable" }, 503));
  h.http.route("/fapi/v1/order", () => jsonRes(orderFixture({ clientOrderId: "cls-retry", type: "MARKET", status: "FILLED" })));

  const result = await h.svc.closePosition("BTCUSDT");

  expect(result.ok).toBe(true);
  expect(h.http.callsTo("/fapi/v2/positionRisk").length).toBeGreaterThanOrEqual(2);
  expect(h.sleeps.length).toBe(1);
  expect(auditExists("position.close.retrying")).toBe(true);
});

test("flatten retries transient cancel and snapshot failures", async () => {
  const h = setup();
  const attempts = { orders: 0, cancel: 0, algo: 0 };
  const summary = await cancelAllAndFlatten(
    "acct-retry",
    {
      getOpenOrders: async () => {
        attempts.orders += 1;
        if (attempts.orders === 1) throw new TransportTimeoutError("openOrders");
        return [
          {
            clientOrderId: "live-order-1",
            symbol: "BTCUSDT",
            side: "SELL",
            type: "LIMIT",
            status: "NEW",
            price: "52000",
            origQty: "0.001",
            executedQty: "0",
            avgPrice: "0",
            reduceOnly: false,
            closePosition: false,
            orderId: 1,
            updateTime: 1,
            time: 1,
          },
        ];
      },
      getOpenAlgoOrders: async () => {
        attempts.algo += 1;
        if (attempts.algo === 1) throw new TransportTimeoutError("openAlgoOrders");
        return [];
      },
      getOpenPositions: async () => [],
      cancelAllOpenOrders: async () => {
        attempts.cancel += 1;
        if (attempts.cancel === 1) return Promise.reject(new BinanceApiError(-1000, "server error", 503, "/fapi/v1/allOpenOrders"));
        return [];
      },
      cancelAllAlgoOrders: async () => ({}),
      closePosition: async () => ({ ok: true, clientOrderId: "x" }),
      sleep: async () => undefined,
    },
    "test",
    h.profile,
  );

  expect(summary.failures).toEqual([]);
  expect(summary.canceledOrderIds).toContain("live-order-1");
  expect(attempts.orders).toBe(2);
  expect(attempts.cancel).toBe(2);
  expect(attempts.algo).toBe(2);
  expect(auditExists("emergency.flatten.retrying")).toBe(true);
});

test("order creation is never retried on a transient failure", async () => {
  const h = setup();
  let posts = 0;
  h.http.script("/fapi/v1/order", () => {
    posts += 1;
    return jsonRes({ code: -1000, msg: "Internal error" }, 503);
  });
  const result = await h.svc.submitOrder({ symbol: "BTCUSDT", side: "BUY", type: "MARKET", qty: "0.001", clientOrderId: "never-retry" });
  expect(result.ok).toBe(false);
  if (posts !== 1) throw new Error(`expected one POST, got ${posts}; error=${result.error}`);
  expect(posts).toBe(1);
  expect(h.sleeps.length).toBe(0);
});
