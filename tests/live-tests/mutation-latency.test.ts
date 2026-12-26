/**
 * Latency benchmark: submit / cancel / flatten while a reconciliation pass is
 * doing slow exchange reads. Prints p50/p99 (ms) as JSON so the numbers can be
 * compared before and after the mutation-queue split.
 */

import { BinanceRestClient } from "@/lib/server/binance/rest";
import { RateLimiter } from "@/lib/server/binance/ratelimit";
import { OrderService } from "@/lib/server/binance/orders";
import { extractConstraints } from "@/lib/server/binance/filters";
import { Reconciler } from "@/lib/server/binance/recon";
import { createIntent, updateIntent } from "@/lib/server/binance/intents";
import { liveState } from "@/lib/server/binance/state";
import { resetServerConfigForTests } from "@/lib/server/env/config";
import { resetAlertsForTests } from "@/lib/server/alerts/dispatch";
import { RUNTIME_KEYS, setRuntime } from "@/lib/server/runtime/flags";
import { persistenceProfileFromConfig } from "@/lib/server/profile/context";
import { getDb } from "@/lib/server/db/connection";
import { BTCUSDT_INFO, FakeHttp, freshEnv, installFakes, jsonRes, makeCfg, orderFixture } from "./helpers";

jest.setTimeout(180_000);

const RECON_READ_MS = 400;
const SAMPLES = 9;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: Math.round(percentile(sorted, 50) * 10) / 10,
    p99: Math.round(percentile(sorted, 99) * 10) / 10,
    max: Math.round(sorted[sorted.length - 1] * 10) / 10,
  };
}

function setup() {
  resetAlertsForTests();
  const base = freshEnv(makeCfg());
  const cfg = base;
  liveState().symbolLeverage.set("BTCUSDT", "1");
  const http = new FakeHttp();
  installFakes(http);
  const profile = persistenceProfileFromConfig(cfg);
  const rest = new BinanceRestClient(cfg, new RateLimiter(cfg.rateInternalPerMin), async () => undefined);
  rest.setTransportForTests(http);
  setRuntime(RUNTIME_KEYS.executionEnabled, "true", Date.now(), profile);
  setRuntime(RUNTIME_KEYS.killSwitch, "false", Date.now(), profile);
  setRuntime(RUNTIME_KEYS.frozen, "false", Date.now(), profile);
  setRuntime(RUNTIME_KEYS.frozenReason, "", Date.now(), profile);

  http.route("/fapi/v1/userTrades", () => jsonRes([]));
  http.route("/fapi/v1/allOpenOrders", () => jsonRes({}));
  http.route("/fapi/v1/openAlgoOrders", () => jsonRes([]));
  http.route("/fapi/v1/algoOpenOrders", () => jsonRes([]));
  http.route("/fapi/v2/positionRisk", () =>
    jsonRes([
      {
        symbol: "BTCUSDT",
        positionAmt: "0.001",
        entryPrice: "50000",
        markPrice: "50000",
        unRealizedProfit: "0",
        liquidationPrice: "35000",
        leverage: "1",
        positionSide: "BOTH",
      },
    ]),
  );
  http.route("/fapi/v1/algoOrder", () => {
    const call = http.calls[http.calls.length - 1];
    const clientAlgoId = new URL(call.url).searchParams.get("clientAlgoId") ?? "";
    if (call.method === "DELETE") return jsonRes({ algoId: 1, clientAlgoId, code: "200", msg: "success" });
    return jsonRes({
      algoId: 1,
      clientAlgoId,
      algoType: "CONDITIONAL",
      orderType: "STOP_MARKET",
      symbol: "BTCUSDT",
      side: "SELL",
      algoStatus: "NEW",
      triggerPrice: "45000",
      quantity: "",
      closePosition: true,
      createTime: 1,
      updateTime: 1,
    });
  });
  http.route("/fapi/v1/order", () => {
    const call = http.calls[http.calls.length - 1];
    const params = new URL(call.url).searchParams;
    return jsonRes(
      orderFixture({
        clientOrderId: params.get("newClientOrderId") ?? "bench-order",
        symbol: "BTCUSDT",
        side: params.get("side") === "BUY" ? "BUY" : "SELL",
        type: params.get("type") ?? "MARKET",
        status: "FILLED",
        origQty: params.get("quantity") ?? "0.001",
        executedQty: params.get("quantity") ?? "0.001",
        avgPrice: "50000",
      }),
    );
  });

  const constraints = extractConstraints(BTCUSDT_INFO);
  const svc = new OrderService({
    cfg,
    rest,
    getConstraints: (s) => (s === "BTCUSDT" ? constraints : null),
    getReferencePrice: async () => ({ price: "50000", at: Date.now() }),
    getRiskSnapshot: () => ({
      balanceUsd: 1000,
      grossExposureUsd: 0,
      openOrderCount: 0,
      openPositionCount: 0,
      realizedTodayUsd: 0,
      unrealizedPnlUsd: 0,
      unrealizedPnlFresh: true,
    }),
    freeze: () => undefined,
    unfreeze: () => undefined,
    emit: () => undefined,
    sleep: async () => undefined,
  });

  const recon = new Reconciler({
    persistenceProfile: profile,
    rest,
    // Simulates the REST read phase of a reconciliation pass.
    snapshot: async () => {
      await sleep(RECON_READ_MS);
    },
    freeze: () => undefined,
    unfreeze: () => undefined,
  });

  const resetIntents = () => {
    getDb().prepare(`DELETE FROM order_intents WHERE profile_id = ?`).run(profile.id);
  };
  const addCancelableAlgoIntent = (clientOrderId: string) => {
    createIntent(
      {
        clientOrderId,
        clientAlgoId: clientOrderId,
        kind: "algo",
        symbol: "BTCUSDT",
        side: "SELL",
        type: "STOP_MARKET",
        qty: "",
        stopPrice: "45000",
        reduceOnly: true,
      },
      Date.now(),
      profile,
    );
    updateIntent(clientOrderId, { status: "SUBMITTED" }, Date.now(), profile);
  };

  return { svc, recon, resetIntents, addCancelableAlgoIntent };
}

async function bench(
  h: ReturnType<typeof setup>,
  name: string,
  prepare: (i: number) => Promise<void>,
  op: (i: number) => Promise<unknown>,
): Promise<number[]> {
  const times: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    await prepare(i);
    // Simulated reconciliation pass starts and enters its slow read phase.
    const recon = h.recon.run(`bench-${name}-${i}`).catch(() => undefined);
    await sleep(30);
    const t0 = performance.now();
    await op(i);
    times.push(performance.now() - t0);
    await recon;
    await sleep(5);
  }
  return times;
}

test("submit, cancel and flatten latency while reconciliation reads are in flight", async () => {
  const h = setup();
  const results: Record<string, ReturnType<typeof summary>> = {};

  results.submit = summary(
    await bench(
      h,
      "submit",
      async () => {
        h.resetIntents();
      },
      (i) =>
        h.svc.submitOrder({
          symbol: "BTCUSDT",
          side: "BUY",
          type: "MARKET",
          qty: "0.001",
          clientOrderId: `bench-sub-${i}-${Date.now()}`,
        }),
    ),
  );

  results.cancel = summary(
    await bench(
      h,
      "cancel",
      async (i) => {
        h.resetIntents();
        h.addCancelableAlgoIntent(`bench-cancel-${i}`);
      },
      (i) => h.svc.cancelOrder(`bench-cancel-${i}`, "BTCUSDT"),
    ),
  );

  results.flatten = summary(
    await bench(
      h,
      "flatten",
      async () => {
        h.resetIntents();
      },
      () => h.svc.emergencyClosePosition("BTCUSDT"),
    ),
  );

  // eslint-disable-next-line no-console
  console.log(`BENCH_LATENCY ${JSON.stringify(results)}`);
  expect(results.submit.p50).toBeGreaterThan(0);
});
