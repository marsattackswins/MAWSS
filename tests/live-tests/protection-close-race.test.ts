/**
 * Regression test for the Dec 24 -4509 race: a close filled on the exchange
 * while local state still showed the position, and a TP/SL placement sent a
 * closePosition order into the already-flat position.
 *
 * Fix under test:
 *  - emergency close always holds the mutation lock (no lock-less bypass),
 *  - protection placement reads the exchange position under that lock and
 *    refuses cleanly when the position is already closed.
 */

import { BinanceRestClient } from "@/lib/server/binance/rest";
import { RateLimiter } from "@/lib/server/binance/ratelimit";
import { OrderService } from "@/lib/server/binance/orders";
import { extractConstraints } from "@/lib/server/binance/filters";
import { liveState } from "@/lib/server/binance/state";
import { getProtectionIntent, saveProtectionIntent } from "@/lib/server/binance/protection";
import { resetMutationQueueForTests } from "@/lib/server/binance/mutation-queue";
import { resetAlertsForTests } from "@/lib/server/alerts/dispatch";
import { RUNTIME_KEYS, setRuntime } from "@/lib/server/runtime/flags";
import { persistenceProfileFromConfig } from "@/lib/server/profile/context";
import type { PositionRiskRow } from "@/lib/server/binance/types";
import { BTCUSDT_INFO, FakeHttp, freshEnv, installFakes, jsonRes, makeCfg, orderFixture } from "./helpers";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function shortRow(): PositionRiskRow {
  return {
    symbol: "BTCUSDT",
    positionAmt: "-0.012",
    entryPrice: "49100",
    markPrice: "49113",
    unRealizedProfit: "0",
    liquidationPrice: "0",
    leverage: "10",
    positionSide: "BOTH",
  } as PositionRiskRow;
}

function setup() {
  resetMutationQueueForTests();
  resetAlertsForTests();
  const base = freshEnv(makeCfg());
  liveState().symbolLeverage.set("BTCUSDT", "10");
  const http = new FakeHttp();
  installFakes(http);
  const profile = persistenceProfileFromConfig(base);
  const rest = new BinanceRestClient(base, new RateLimiter(base.rateInternalPerMin), async () => undefined);
  rest.setTransportForTests(http);
  setRuntime(RUNTIME_KEYS.executionEnabled, "true", Date.now(), profile);
  setRuntime(RUNTIME_KEYS.killSwitch, "false", Date.now(), profile);
  setRuntime(RUNTIME_KEYS.frozen, "false", Date.now(), profile);

  const exchange = { positions: [shortRow()] as PositionRiskRow[], algoOrders: [] as unknown[] };
  const constraints = extractConstraints(BTCUSDT_INFO);
  const svc = new OrderService({
    cfg: base,
    rest,
    getConstraints: (s) => (s === "BTCUSDT" ? constraints : null),
    getReferencePrice: async () => ({ price: "49113", at: Date.now() }),
    getRiskSnapshot: () => ({
      balanceUsd: 1000,
      grossExposureUsd: 0,
      openOrderCount: 0,
      openPositionCount: 1,
      realizedTodayUsd: 0,
      unrealizedPnlUsd: 0,
      unrealizedPnlFresh: true,
    }),
    freeze: () => undefined,
    unfreeze: () => undefined,
    emit: () => undefined,
    sleep: async () => undefined,
  });

  http.route("/fapi/v2/positionRisk", () => jsonRes(exchange.positions));
  http.route("/fapi/v1/openOrders", () => jsonRes([]));
  http.route("/fapi/v1/openAlgoOrders", () => jsonRes(exchange.algoOrders));
  http.route("/fapi/v1/algoOpenOrders", () => jsonRes([]));
  http.route("/fapi/v1/allOpenOrders", () => jsonRes({}));
  http.route("/fapi/v1/algoOrder", () => {
    const call = http.calls[http.calls.length - 1];
    const clientAlgoId = new URL(call.url).searchParams.get("clientAlgoId") ?? "tp";
    return jsonRes({
      algoId: 1,
      clientAlgoId,
      algoType: "CONDITIONAL",
      orderType: "TAKE_PROFIT_MARKET",
      symbol: "BTCUSDT",
      side: "BUY",
      algoStatus: "NEW",
      triggerPrice: "47399.2",
      quantity: "",
      closePosition: true,
      createTime: 1,
      updateTime: 1,
    });
  });
  http.route("/fapi/v1/premiumIndex", () => jsonRes({ symbol: "BTCUSDT", markPrice: "49113", time: Date.now() }));

  // The local live position still shows the short (stream event not processed).
  liveState().positions.set("BTCUSDT", {
    symbol: "BTCUSDT",
    side: "short",
    qty: "0.012",
    entryPrice: "49100",
    markPrice: "49113",
    unrealizedProfit: "0",
    leverage: "10",
    liquidationPrice: "0",
    notional: "589",
    updatedAt: 1,
  });

  return { svc, http, exchange, profile };
}

const algoPosts = (http: FakeHttp) =>
  http.callsTo("/fapi/v1/algoOrder").filter((call) => call.method === "POST");

test("protection placement against a stale local position refuses cleanly instead of sending -4509", async () => {
  const h = setup();
  // Close already filled on the exchange; the stream has not updated local state.
  h.exchange.positions = [];

  const out = await h.svc.protectPosition({ symbol: "BTCUSDT", tpPrice: "47399.2" });

  expect(out.tp?.ok).toBe(false);
  expect(out.tp?.error).toContain("No open position for BTCUSDT");
  expect(out.tp?.error).not.toContain("-4509");
  expect(algoPosts(h.http)).toHaveLength(0);
  expect(getProtectionIntent("BTCUSDT", h.profile)).toBeNull();
});

test("a protect request racing an emergency close waits for the close and then sees the flat exchange position", async () => {
  const h = setup();
  // Emergency close POST fills on the exchange after a short delay, then the
  // exchange position becomes flat. Local state is never updated (no stream).
  h.http.script("/fapi/v1/order", (async () => {
    await sleep(40);
    h.exchange.positions = [];
    return jsonRes(
      orderFixture({
        clientOrderId: "em-race",
        type: "MARKET",
        status: "FILLED",
        side: "BUY",
        origQty: "0.012",
        executedQty: "0.012",
        avgPrice: "49113",
      }),
    );
  }) as unknown as () => ReturnType<typeof jsonRes>);
  saveProtectionIntent({ symbol: "BTCUSDT", side: "short", tpPrice: "47399.2", slPrice: null }, Date.now(), h.profile);

  const closePromise = h.svc.emergencyClosePosition("BTCUSDT");
  await sleep(5);
  const protectPromise = h.svc.protectPosition({ symbol: "BTCUSDT", tpPrice: "47399.2" });

  const [close, protect] = await Promise.all([closePromise, protectPromise]);

  expect(close.ok).toBe(true);
  expect(protect.tp?.ok).toBe(false);
  expect(protect.tp?.error).toContain("No open position for BTCUSDT");
  // No closePosition TP was ever sent into the flat book: no -4509 possible.
  expect(algoPosts(h.http)).toHaveLength(0);
  expect(getProtectionIntent("BTCUSDT", h.profile)).toBeNull();
});
