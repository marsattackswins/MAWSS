#!/usr/bin/env tsx

/**
 * Stage 4 testnet check (NOT part of CI). Binance Demo Trading only.
 *
 * Verifies:
 *  A1 stops follow size changes (open, scale-in, partial close, close rest)
 *  A2 orphan stop sweep after an external close (sibling legs cancelled)
 *  A3 risk caps update and fastExecution toggle guard
 *  B3 flatten all on 2 symbols with the user-data stream stopped
 *
 * Safety: refuses unless testnet/demo; temp DB; always cleans up positions/stops.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";

for (const file of [".env.integration", ".env.local"]) {
  const full = path.join(process.cwd(), file);
  if (fs.existsSync(full)) dotenv.config({ path: full, quiet: true });
}

const moduleInternals = Module as unknown as {
  _resolveFilename: (request: string, ...rest: unknown[]) => string;
};
const originalResolve = moduleInternals._resolveFilename;
moduleInternals._resolveFilename = function resolve(request: string, ...rest: unknown[]): string {
  if (request === "server-only") return path.resolve(process.cwd(), "__mocks__/server-only.js");
  return originalResolve.call(this, request, ...rest);
};

async function loadServerModules() {
  const [{ resetDbForTests }, { resetServerConfigForTests }, { resetClockForTests }, stateMod, { resetBrokerClientsForTests }, managerMod, flags, helpers] = await Promise.all([
    import("@/lib/server/db/connection"),
    import("@/lib/server/env/config"),
    import("@/lib/server/binance/clock"),
    import("@/lib/server/binance/state"),
    import("@/lib/server/binance/transport"),
    import("@/lib/server/binance/manager"),
    import("@/lib/server/runtime/flags"),
    import("../tests/integration/helpers"),
  ]);
  return {
    resetDbForTests,
    resetServerConfigForTests,
    resetClockForTests,
    resetLiveStateForTests: stateMod.resetLiveStateForTests,
    liveState: stateMod.liveState,
    resetBrokerClientsForTests,
    BinanceLiveManager: managerMod.BinanceLiveManager,
    resetLiveManagerForTests: managerMod.resetLiveManagerForTests,
    setRuntime: flags.setRuntime,
    RUNTIME_KEYS: flags.RUNTIME_KEYS,
    loadTestnetConfig: helpers.loadTestnetConfig,
    assertTestnetSafety: helpers.assertTestnetSafety,
  };
}

const BTC = "BTCUSDT";
const ETH = "ETHUSDT";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type AlgoRow = { clientAlgoId?: string; symbol?: string; quantity?: string; type?: string; triggerPrice?: string };

async function main(): Promise<number> {
  const {
    resetDbForTests, resetServerConfigForTests, resetClockForTests, resetLiveStateForTests,
    liveState, resetBrokerClientsForTests, BinanceLiveManager, resetLiveManagerForTests,
    setRuntime, RUNTIME_KEYS, loadTestnetConfig, assertTestnetSafety,
  } = await loadServerModules();

  const cfg = loadTestnetConfig();
  assertTestnetSafety(cfg);
  if (cfg.env !== "testnet") {
    console.error("Refusing: config is not testnet");
    return 2;
  }
  const fastCfg = {
    ...cfg,
    fastExecution: true,
    dbPath: path.join(os.tmpdir(), `maws-stage4-${crypto.randomBytes(6).toString("hex")}.db`),
  };
  resetServerConfigForTests(fastCfg);
  resetDbForTests(fastCfg.dbPath);
  resetClockForTests();
  resetLiveStateForTests();
  resetBrokerClientsForTests();
  resetLiveManagerForTests();
  setRuntime(RUNTIME_KEYS.executionEnabled, "true");

  const manager = new BinanceLiveManager(fastCfg);
  resetLiveManagerForTests(manager);
  const channel = (manager as unknown as { fastOrderChannel: { client: Record<string, unknown> } | null }).fastOrderChannel;
  if (!channel) {
    console.error("Fast order channel was not created");
    return 1;
  }
  const client = channel.client as unknown as {
    getPositionsV3(params?: { symbol?: string }): Promise<Array<{ symbol: string; positionAmt?: string }>>;
    getOpenAlgoOrders(params: { symbol?: string }): Promise<AlgoRow[]>;
    submitNewOrder(params?: Record<string, unknown>): Promise<unknown>;
    cancelAlgoOrder(params?: Record<string, unknown>): Promise<unknown>;
  };

  const results: Array<{ name: string; ok: boolean; detail: string }> = [];
  const record = (name: string, ok: boolean, detail: string) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
  };
  const mark = async (symbol: string): Promise<number> => {
    const res = await fetch(`https://demo-fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`);
    const data = (await res.json()) as { markPrice?: string };
    return Number(data.markPrice);
  };
  const exchangeInfo = async (symbol: string): Promise<{ minNotional: number; stepSize: string }> => {
    const res = await fetch(`https://demo-fapi.binance.com/fapi/v1/exchangeInfo`);
    const data = (await res.json()) as { symbols?: Array<{ symbol: string; filters: Array<{ filterType: string; stepSize?: string; notional?: string }> }> };
    const sym = (data.symbols ?? []).find((x) => x.symbol === symbol);
    const lot = sym?.filters.find((f) => f.filterType === "LOT_SIZE");
    const not = sym?.filters.find((f) => f.filterType === "MIN_NOTIONAL");
    return { minNotional: Number(not?.notional ?? 0), stepSize: lot?.stepSize ?? "0.001" };
  };
  const algos = async (symbol: string): Promise<AlgoRow[]> => {
    const rows = await client.getOpenAlgoOrders({ symbol });
    return (Array.isArray(rows) ? rows : []).filter((r) => (r.symbol ?? symbol) === symbol);
  };
  const exchangeQty = async (symbol: string): Promise<number> => {
    const rows = await client.getPositionsV3({ symbol });
    const row = rows.find((r) => r.symbol === symbol);
    return row ? Number(row.positionAmt) : 0;
  };
  const waitFor = async (fn: () => Promise<boolean>, ms: number, label: string): Promise<boolean> => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      try {
        if (await fn()) return true;
      } catch {
        // retry
      }
      await sleep(250);
    }
    console.log(`  timeout waiting for ${label} after ${ms} ms`);
    return false;
  };
  const cleanupSymbol = async (symbol: string): Promise<void> => {
    try {
      for (const row of await algos(symbol)) {
        if (row.clientAlgoId) await client.cancelAlgoOrder({ clientAlgoId: row.clientAlgoId }).catch(() => null);
      }
      for (let i = 0; i < 3; i += 1) {
        const amt = await exchangeQty(symbol);
        if (amt === 0) break;
        await client.submitNewOrder({
          symbol,
          side: amt > 0 ? "SELL" : "BUY",
          type: "MARKET",
          quantity: String(Math.abs(amt)),
          newClientOrderId: `x-AmC1cKnhs4c-${crypto.randomBytes(3).toString("hex")}`,
        }).catch(() => null);
        await sleep(600);
      }
    } catch {
      // best effort
    }
  };
  const placeStopPair = async (symbol: string, ratioTp: number, ratioSl: number): Promise<void> => {
    const m = await mark(symbol);
    const pos = liveState().positions.get(symbol);
    const isLong = pos?.side !== "short";
    const tp = (isLong ? m * (1 + ratioTp) : m * (1 - ratioTp)).toFixed(symbol === BTC ? 1 : 2);
    const sl = (isLong ? m * (1 - ratioSl) : m * (1 + ratioSl)).toFixed(symbol === BTC ? 1 : 2);
    const res = await manager.fastProtect(symbol, tp, sl);
    if (!res.ok) console.log(`  fastProtect failed for ${symbol}: ${res.error ?? JSON.stringify(res)}`);
    await sleep(400);
  };
  const flatAll = async (): Promise<void> => {
    await cleanupSymbol(BTC);
    await cleanupSymbol(ETH);
  };

  const btcInfo = await exchangeInfo(BTC);
  const ethInfo = await exchangeInfo(ETH);
  const btcMark0 = await mark(BTC);
  const ethMark0 = await mark(ETH);
  const btcStep = Number(btcInfo.stepSize);
  const ethStep = Number(ethInfo.stepSize);
  const btcDec = (btcInfo.stepSize.split(".")[1] || "").length;
  const ethDec = (ethInfo.stepSize.split(".")[1] || "").length;
  const btcBase = Math.ceil(((btcInfo.minNotional * 1.2) / btcMark0) / btcStep - 1e-9) * btcStep;
  const ethBase = Math.ceil(((ethInfo.minNotional * 1.2) / ethMark0) / ethStep - 1e-9) * ethStep;
  const BQ = btcBase.toFixed(btcDec);
  const EQ = ethBase.toFixed(ethDec);
  const BQ2 = (btcBase * 2).toFixed(btcDec);

  try {
    await flatAll();
    console.log("Starting manager on testnet...");
    await manager.ensureStarted();
    const waitStart = Date.now();
    while (!manager.tradeGate().canTrade) {
      if (Date.now() - waitStart > 90_000) throw new Error(`Gate did not open: ${JSON.stringify(manager.tradeGate())}`);
      await sleep(200);
    }
    console.log(`Gate open after ${Date.now() - waitStart} ms`);

    // ---------- A3 risk caps defaults + update ----------
    const defaults = manager.riskLimits();
    console.log("Default risk caps:", JSON.stringify({
      maxOrderNotionalUsd: defaults.maxOrderNotionalUsd,
      maxGrossExposureUsd: defaults.maxGrossExposureUsd,
      maxOpenPositions: defaults.maxOpenPositions,
      dailyLossPct: defaults.dailyLossPct,
      maxOpenOrders: defaults.maxOpenOrders,
    }));
    const btcMark = await mark(BTC);
    const topbarMinNotional = 10 * 10; // min TopBar margin 10 USDT x min leverage preset 10x
    record("A3 active caps read", defaults.maxOrderNotionalUsd > 0 && defaults.maxGrossExposureUsd > 0 && defaults.maxOpenPositions > 0 && defaults.dailyLossPct > 0,
      `ACTIVE: maxOrderNotional=$${defaults.maxOrderNotionalUsd}, maxGross=$${defaults.maxGrossExposureUsd}, maxOpenPositions=${defaults.maxOpenPositions}, dailyLoss=${defaults.dailyLossPct}%, maxOpenOrders=${defaults.maxOpenOrders} (env override); source defaults: 50/100/3/50/10; TopBar min 10 USDT margin x 10x = ~$${topbarMinNotional}, BTC mark $${btcMark.toFixed(1)}; TopBar min size is accepted at active cap $${defaults.maxOrderNotionalUsd} but blocked at cap $35`);
    const before = manager.riskLimits();
    manager.updateRiskLimits({ maxOrderNotionalUsd: 35, maxOpenPositions: 2, dailyLossPct: 40 });
    const after = manager.riskLimits();
    record("A3 update caps", after.maxOrderNotionalUsd === 35 && after.maxOpenPositions === 2 && after.dailyLossPct === 40,
      `order 50->${after.maxOrderNotionalUsd}, positions 3->${after.maxOpenPositions}, loss 50->${after.dailyLossPct}%`);
    const tooBig = await manager.fastPlaceOrder({ symbol: BTC, side: "BUY", type: "MARKET", qty: BQ, clientOrderId: `x-AmC1cKnhs4r-${crypto.randomBytes(3).toString("hex")}` });
    record("A3 cap rejects oversize", !tooBig.ok && /RISK_MAX_ORDER_NOTIONAL/.test(tooBig.error ?? ""), `qty ${BQ} (~$${(Number(BQ) * btcMark).toFixed(2)}) -> ${tooBig.ok ? "ACCEPTED" : tooBig.error}`);
    manager.updateRiskLimits({ maxOrderNotionalUsd: before.maxOrderNotionalUsd, maxOpenPositions: before.maxOpenPositions, dailyLossPct: before.dailyLossPct });

    // ---------- A1 stops follow size ----------
    const entry = await manager.fastPlaceOrder({ symbol: BTC, side: "BUY", type: "MARKET", qty: BQ, clientOrderId: `x-AmC1cKnhs4a-${crypto.randomBytes(3).toString("hex")}` });
    if (!entry.ok) throw new Error(`entry failed: ${entry.error}`);
    await waitFor(async () => Math.abs(await exchangeQty(BTC) - btcBase) < 1e-9, 10_000, `open ${BQ}`);
    await waitFor(async () => Math.abs(Number(liveState().positions.get(BTC)?.qty ?? 0) - btcBase) < 1e-9, 10_000, `local position ${BQ}`);
    await placeStopPair(BTC, 0.02, 0.02);
    const legsAfterOpen = await algos(BTC);
    record(`A1 open stops match ${BQ}`, legsAfterOpen.length === 2 && legsAfterOpen.every((o) => o.quantity === BQ),
      `algos=${legsAfterOpen.map((o) => `${o.type}:${o.quantity}`).join(",")}`);

    // scale-in BQ -> position 2*BQ
    const add = await manager.fastPlaceOrder({ symbol: BTC, side: "BUY", type: "MARKET", qty: BQ, clientOrderId: `x-AmC1cKnhs4b-${crypto.randomBytes(3).toString("hex")}` });
    if (!add.ok) throw new Error(`scale-in failed: ${add.error}`);
    const resizedUp = await waitFor(async () => {
      const rows = await algos(BTC);
      return rows.length === 2 && rows.every((o) => o.quantity === BQ2);
    }, 12_000, `stops resized to ${BQ2}`);
    const legsAfterAdd = await algos(BTC);
    record(`A1 scale-in stops -> ${BQ2}`, resizedUp,
      `position=${await exchangeQty(BTC)}, algos=${legsAfterAdd.map((o) => `${o.type}:${o.quantity}`).join(",")}`);

    // partial close BQ -> position BQ
    const half = await manager.fastPlaceOrder({ symbol: BTC, side: "SELL", type: "MARKET", qty: BQ, clientOrderId: `x-AmC1cKnhs4c-${crypto.randomBytes(3).toString("hex")}` });
    if (!half.ok) throw new Error(`partial close failed: ${half.error}`);
    const resizedDown = await waitFor(async () => {
      const rows = await algos(BTC);
      return rows.length === 2 && rows.every((o) => o.quantity === BQ);
    }, 12_000, `stops resized to ${BQ}`);
    const legsAfterHalf = await algos(BTC);
    record(`A1 partial close stops -> ${BQ}`, resizedDown,
      `position=${await exchangeQty(BTC)}, algos=${legsAfterHalf.map((o) => `${o.type}:${o.quantity}`).join(",")}`);

    // toggle guard while position open
    const guard = await manager.setFastExecution(false);
    record("B2 toggle refused while open", !guard.ok && manager.cfg.fastExecution === true, `result=${JSON.stringify(guard)}`);

    // close rest
    const close = await manager.fastClosePosition(BTC);
    if (!close.ok) throw new Error(`close failed: ${close.error}`);
    const flatOk = await waitFor(async () => (await exchangeQty(BTC)) === 0 && (await algos(BTC)).length === 0, 10_000, "flat and zero algos");
    record("A1 close rest -> flat, 0 algos", flatOk,
      `position=${await exchangeQty(BTC)}, algos=${(await algos(BTC)).length}, close stopsCanceled=${close.stopsCanceled ?? "n/a"}`);

    // toggle when flat: off then on
    const off = await manager.setFastExecution(false);
    const on = await manager.setFastExecution(true);
    record("B2 toggle off/on when flat", off.ok && off.fastExecution === false && on.ok && on.fastExecution === true,
      `off=${JSON.stringify(off)}, on=${JSON.stringify(on)}`);

    // ---------- A2 orphan sweep after external close ----------
    const e2 = await manager.fastPlaceOrder({ symbol: BTC, side: "BUY", type: "MARKET", qty: BQ, clientOrderId: `x-AmC1cKnhs4d-${crypto.randomBytes(3).toString("hex")}` });
    if (!e2.ok) throw new Error(`entry2 failed: ${e2.error}`);
    await waitFor(async () => Math.abs(await exchangeQty(BTC) - btcBase) < 1e-9, 10_000, `open ${BQ} for orphan test`);
    await waitFor(async () => Math.abs(Number(liveState().positions.get(BTC)?.qty ?? 0) - btcBase) < 1e-9, 10_000, "local position for orphan");
    await placeStopPair(BTC, 0.02, 0.02);
    const beforeOrphan = await algos(BTC);
    // External close (other client): plain opposite MARKET directly on exchange.
    await client.submitNewOrder({ symbol: BTC, side: "SELL", type: "MARKET", quantity: BQ, newClientOrderId: `x-AmC1cKnhs4e-${crypto.randomBytes(3).toString("hex")}` });
    const orphanGone = await waitFor(async () => (await exchangeQty(BTC)) === 0 && (await algos(BTC)).length === 0, 15_000, "orphans swept");
    record("A2 orphan stops cancelled", beforeOrphan.length === 2 && orphanGone,
      `before=${beforeOrphan.length} algos, after=${(await algos(BTC)).length} algos, position=${await exchangeQty(BTC)}`);

    // ---------- B3 flatten all with 2 symbols and stream stopped ----------
    const eB = await manager.fastPlaceOrder({ symbol: BTC, side: "BUY", type: "MARKET", qty: BQ, clientOrderId: `x-AmC1cKnhs4f-${crypto.randomBytes(3).toString("hex")}` });
    const eE = await manager.fastPlaceOrder({ symbol: ETH, side: "SELL", type: "MARKET", qty: EQ, clientOrderId: `x-AmC1cKnhs4g-${crypto.randomBytes(3).toString("hex")}` });
    if (!eB.ok || !eE.ok) throw new Error(`panic entries failed: ${eB.error ?? ""} ${eE.error ?? ""}`);
    await waitFor(async () => Math.abs(await exchangeQty(BTC) - btcBase) < 1e-9 && Math.abs(await exchangeQty(ETH) - ethBase) < 1e-9, 10_000, "2 symbols open");
    await waitFor(async () => liveState().positions.has(BTC) && liveState().positions.has(ETH), 10_000, "local 2 positions");
    await placeStopPair(BTC, 0.02, 0.02);
    await placeStopPair(ETH, 0.02, 0.02);
    const prePanic = { btc: (await algos(BTC)).length, eth: (await algos(ETH)).length };
    // Force the user-data/chart stream down while keeping REST.
    const stream = (manager as unknown as { stream: { stop?: () => void } | null }).stream;
    stream?.stop?.();
    await sleep(1500);
    const panic = await manager.fastFlattenAll("operator:stage4-test");
    const panicOk = await waitFor(async () => (await exchangeQty(BTC)) === 0 && (await exchangeQty(ETH)) === 0 && (await algos(BTC)).length === 0 && (await algos(ETH)).length === 0, 15_000, "panic flat + 0 algos");
    record("B3 flatten all 2 symbols (stream down)", panicOk,
      `pre algos BTC=${prePanic.btc} ETH=${prePanic.eth}; closed=${panic.closedPositions.map((p) => p.symbol).join(",")}; canceled=${panic.canceledOrderIds.length}; failures=${panic.failures.length}; post positions BTC=${await exchangeQty(BTC)} ETH=${await exchangeQty(ETH)}, algos ${(await algos(BTC)).length}/${(await algos(ETH)).length}`);

    const failed = results.filter((r) => !r.ok);
    console.log(`\nStage 4 script: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
    if (failed.length > 0) for (const f of failed) console.log(`  FAILED: ${f.name}: ${f.detail}`);
    return failed.length === 0 ? 0 : 1;
  } catch (err) {
    console.error("Stage 4 script error:", err);
    return 1;
  } finally {
    try {
      await flatAll();
    } catch {
      // best effort
    }
    try {
      manager.stop();
    } catch {
      // best effort
    }
  }
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(err);
  process.exit(1);
});
