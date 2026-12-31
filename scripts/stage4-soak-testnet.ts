#!/usr/bin/env tsx

/**
 * Stage 4 testnet soak test (NOT part of CI). Binance Demo Trading only.
 *
 * Runs 30 minutes (default) of mixed random actions:
 *  - market open/close, scale-in, partial scale-out
 *  - limit place/cancel
 *  - TP/SL place, modify (drag), cancel/re-add
 * Then checks: exchange has no leftover orders or algo orders, no unprotected
 * open position, and server state (what the UI renders) matches the exchange.
 *
 * Usage: MAWS_ENV=testnet npx tsx scripts/stage4-soak-testnet.ts [--minutes 30]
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

type AlgoRow = { clientAlgoId?: string; symbol?: string; quantity?: string; type?: string; orderType?: string; triggerPrice?: string; side?: string };
const algoType = (r: AlgoRow): string => r.orderType ?? r.type ?? "";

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

const SPECS = {
  BTCUSDT: { baseQty: 0.004, stepQty: 0.002, priceDp: 1 },
  ETHUSDT: { baseQty: 0.04, stepQty: 0.02, priceDp: 2 },
} as const;
type Sym = keyof typeof SPECS;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randInt = (n: number) => crypto.randomInt(0, n);

async function main(): Promise<number> {
  const {
    resetDbForTests, resetServerConfigForTests, resetClockForTests, resetLiveStateForTests,
    liveState, resetBrokerClientsForTests, BinanceLiveManager, resetLiveManagerForTests,
    setRuntime, RUNTIME_KEYS, loadTestnetConfig, assertTestnetSafety,
  } = await loadServerModules();

  const rawMin = process.argv.indexOf("--minutes");
  const minutes = rawMin >= 0 ? Number(process.argv[rawMin + 1]) : 30;
  if (!Number.isFinite(minutes) || minutes <= 0) {
    console.error("--minutes must be a positive number");
    return 2;
  }
  const cfg = loadTestnetConfig();
  assertTestnetSafety(cfg);
  if (cfg.env !== "testnet") {
    console.error("Refusing: config is not testnet");
    return 2;
  }
  const fastCfg = {
    ...cfg,
    fastExecution: true,
    dbPath: path.join(os.tmpdir(), `maws-stage4-soak-${crypto.randomBytes(6).toString("hex")}.db`),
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
    console.error("Fast order channel missing");
    return 1;
  }
  const client = channel.client as unknown as {
    getPositionsV3(params?: { symbol?: string }): Promise<Array<{ symbol: string; positionAmt?: string }>>;
    getOpenAlgoOrders(params?: { symbol?: string }): Promise<AlgoRow[]>;
    cancelAlgoOrder(params?: Record<string, unknown>): Promise<unknown>;
    getAllOpenOrders?(): Promise<Array<{ clientOrderId?: string; orderId?: number; symbol?: string; type?: string }>>;
  };
  const mark = async (symbol: string): Promise<number> => {
    const res = await fetch(`https://demo-fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`);
    const data = (await res.json()) as { markPrice?: string };
    const m = Number(data.markPrice);
    if (!Number.isFinite(m) || m <= 0) throw new Error(`bad mark for ${symbol}`);
    return m;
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
  const openOrders = async (): Promise<Array<{ clientOrderId?: string; symbol?: string; type?: string }>> => {
    const fn = client.getAllOpenOrders;
    if (!fn) throw new Error("getAllOpenOrders unavailable");
    const rows = await fn.call(client);
    return Array.isArray(rows) ? rows : [];
  };
  const waitFor = async (fn: () => Promise<boolean>, ms: number): Promise<boolean> => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      try {
        if (await fn()) return true;
      } catch {
        // retry
      }
      await sleep(250);
    }
    return false;
  };
  const stats = {
    startedAt: new Date().toISOString(),
    plannedMinutes: minutes,
    actions: {} as Record<string, number>,
    actionFailures: 0,
    mismatches: [] as string[],
    invariantChecks: 0,
    invariantFailures: 0,
    maxAlgos: 0,
    maxOpenOrders: 0,
    sampleChecks: [] as Array<{ at: number; symbol: string; pos: number; algos: number; algoQty: string[] }>,
  };
  const bump = (key: string) => { stats.actions[key] = (stats.actions[key] ?? 0) + 1; };
  const mismatch = (msg: string) => {
    stats.mismatches.push(`${new Date().toISOString()} ${msg}`);
    console.log(`MISMATCH ${msg}`);
  };

  const cleanupSymbol = async (symbol: string): Promise<void> => {
    try {
      for (const row of await algos(symbol)) {
        if (row.clientAlgoId) await client.cancelAlgoOrder?.({ clientAlgoId: row.clientAlgoId }).catch(() => null);
      }
      for (let i = 0; i < 3; i += 1) {
        const amt = await exchangeQty(symbol);
        if (amt === 0) break;
        const id = `x-AmC1cKnhs4s-${crypto.randomBytes(3).toString("hex")}`;
        await manager.fastPlaceOrder({
          symbol, side: amt > 0 ? "SELL" : "BUY", type: "MARKET", qty: String(Math.abs(amt)), clientOrderId: id,
        }).catch(() => null);
        await sleep(500);
      }
    } catch {
      // best effort
    }
  };
  const cleanupAll = async (): Promise<void> => {
    for (const symbol of Object.keys(SPECS) as Sym[]) await cleanupSymbol(symbol);
    // cancel any stray regular orders
    try {
      for (const row of await openOrders()) {
        if (row.clientOrderId && row.symbol) await manager.fastCancelOrder(row.clientOrderId, row.symbol).catch(() => null);
      }
    } catch {
      // best effort
    }
  };
  const protectPair = async (symbol: Sym, side: "BUY" | "SELL", ratio: number): Promise<boolean> => {
    const m = await mark(symbol);
    const dp = SPECS[symbol].priceDp;
    const long = side === "BUY";
    const tp = (long ? m * (1 + ratio) : m * (1 - ratio)).toFixed(dp);
    const sl = (long ? m * (1 - ratio * 0.8) : m * (1 + ratio * 0.8)).toFixed(dp);
    const res = await manager.fastProtect(symbol, tp, sl);
    return res.ok;
  };
  const checkInvariants = async (label: string): Promise<void> => {
    stats.invariantChecks += 1;
    try {
      for (const symbol of Object.keys(SPECS) as Sym[]) {
        const exQty = await exchangeQty(symbol);
        const livePos = liveState().positions.get(symbol);
        const liveQty = livePos ? Number(livePos.qty) : 0;
        if (Math.abs(exQty) !== liveQty) {
          const synced = await waitFor(async () => Math.abs(await exchangeQty(symbol)) === (liveState().positions.get(symbol) ? Number(liveState().positions.get(symbol)!.qty) : 0), 8000);
          if (!synced) {
            stats.invariantFailures += 1;
            mismatch(`${label}: ${symbol} position exchange ${exQty} vs state ${liveQty}`);
          }
        }
        const rows = await algos(symbol);
        stats.maxAlgos = Math.max(stats.maxAlgos, rows.length);
        if (exQty === 0 && rows.length > 0) {
          // Give the sweeper a moment after a close before calling it a mismatch.
          const swept = await waitFor(async () => (await algos(symbol)).length === 0, 6000);
          if (!swept) {
            stats.invariantFailures += 1;
            mismatch(`${label}: ${symbol} flat but ${rows.length} algo orders remain`);
          }
        }
        if (exQty !== 0) {
          const qtyStr = String(Math.abs(exQty));
          if (rows.length > 0 && rows.some((r) => Number(r.quantity) !== Number(qtyStr))) {
            const fixed = await waitFor(async () => (await algos(symbol)).every((r) => Number(r.quantity) === Number(qtyStr)), 6000);
            if (!fixed) {
              stats.invariantFailures += 1;
              mismatch(`${label}: ${symbol} stops ${rows.map((r) => r.quantity).join(",")} do not match position ${qtyStr}`);
            }
          }
          // No unprotected position at any check: a matching-size SL must exist.
          const hasMatchingSl = (list: AlgoRow[]) =>
            list.some((r) => algoType(r) === "STOP_MARKET" && Math.abs(Number(r.quantity) - Math.abs(exQty)) < 1e-9);
          if (!hasMatchingSl(rows)) {
            const protectedOk = await waitFor(async () => hasMatchingSl(await algos(symbol)), 4000);
            if (!protectedOk) {
              stats.invariantFailures += 1;
              mismatch(`${label}: ${symbol} UNPROTECTED: position ${qtyStr} has no matching stop loss (${rows.length} algos)`);
            }
          }
          if (rows.length > 2) {
            stats.invariantFailures += 1;
            mismatch(`${label}: ${symbol} has ${rows.length} algo orders for one position`);
          }
          // UI state equals exchange state: local algo legs equal exchange algo legs.
          const sameAlgoSet = async () => {
            const exIds = (await algos(symbol)).map((r) => r.clientAlgoId ?? "").sort().join(",");
            const locIds = [...liveState().openOrders.values()]
              .filter((o) => o.symbol === symbol && o.kind === "algo")
              .map((o) => o.clientOrderId)
              .sort()
              .join(",");
            return exIds === locIds;
          };
          if (!(await sameAlgoSet())) {
            const converged = await waitFor(sameAlgoSet, 6000);
            if (!converged) {
              const exIds = (await algos(symbol)).map((r) => r.clientAlgoId ?? "").sort();
              const locIds = [...liveState().openOrders.values()]
                .filter((o) => o.symbol === symbol && o.kind === "algo")
                .map((o) => o.clientOrderId)
                .sort();
              stats.invariantFailures += 1;
              mismatch(`${label}: ${symbol} algo orders exchange [${exIds.join(",")}] vs state [${locIds.join(",")}]`);
            }
          }
          if (stats.sampleChecks.length < 60) stats.sampleChecks.push({ at: Date.now(), symbol, pos: exQty, algos: rows.length, algoQty: rows.map((r) => String(r.quantity)) });
        }
      }
      const regular = await openOrders();
      stats.maxOpenOrders = Math.max(stats.maxOpenOrders, regular.length);
      const liveRegular = [...liveState().openOrders.values()].filter((o) => o.kind !== "algo").length;
      if (regular.length !== liveRegular) {
        stats.invariantFailures += 1;
        mismatch(`${label}: regular orders exchange ${regular.length} vs state ${liveRegular}`);
      }
    } catch (err) {
      console.log(`invariant check error (${label}): ${String(err).slice(0, 180)}`);
    }
  };

  const errors: string[] = [];
  try {
    await cleanupAll();
    console.log("Starting manager on testnet...");
    await manager.ensureStarted();
    const waitStart = Date.now();
    while (!manager.tradeGate().canTrade) {
      if (Date.now() - waitStart > 90_000) throw new Error(`Gate did not open: ${JSON.stringify(manager.tradeGate())}`);
      await sleep(200);
    }
    await sleep(1500);
    console.log(`Gate open; running soak for ${minutes} min`);

    const deadline = Date.now() + minutes * 60_000;
    let iter = 0;
    while (Date.now() < deadline) {
      iter += 1;
      const remainingMs = deadline - Date.now();
      const syms = Object.keys(SPECS) as Sym[];
      const sym = syms[randInt(syms.length)];
      const m = await mark(sym);
      const spec = SPECS[sym];
      const pos = liveState().positions.get(sym);
      const hasPos = Boolean(pos && Number(pos.qty) > 0);
      const actionRoll = randInt(100);
      let action = "noop";
      try {
        if (!hasPos && actionRoll < 45) {
          action = "open_market";
          const side: "BUY" | "SELL" = randInt(2) === 0 ? "BUY" : "SELL";
          const res = await manager.fastPlaceOrder({
            symbol: sym, side, type: "MARKET", qty: String(spec.baseQty), clientOrderId: `x-AmC1cKnhs4so-${crypto.randomBytes(4).toString("hex")}`,
          });
          if (!res.ok) { stats.actionFailures += 1; errors.push(`open ${sym}: ${res.error}`); console.log(`ACTION FAIL open ${sym}: ${res.error}`); }
          else {
            const ok = await waitFor(async () => Math.abs(await exchangeQty(sym)) === spec.baseQty, 8000);
            if (!ok) mismatch(`open ${sym} did not show on exchange`);
            await waitFor(async () => Math.abs(Number(liveState().positions.get(sym)?.qty ?? 0)) === spec.baseQty, 6000);
            const pOk = await protectPair(sym, side, 0.02 + Math.random() * 0.015);
            if (!pOk) { stats.actionFailures += 1; errors.push(`protect after open ${sym} failed`); }
            else {
              await waitFor(async () => {
                const rows = await algos(sym);
                return rows.length === 2 && rows.every((r) => Number(r.quantity) === spec.baseQty);
              }, 8000);
            }
          }
        } else if (hasPos && actionRoll < 30) {
          action = "scale_in";
          const p = liveState().positions.get(sym)!;
          const side: "BUY" | "SELL" = p.side === "long" ? "BUY" : "SELL";
          const newQty = Number(p.qty) + spec.stepQty;
          const res = await manager.fastPlaceOrder({
            symbol: sym, side, type: "MARKET", qty: String(spec.stepQty), clientOrderId: `x-AmC1cKnhs4sp-${crypto.randomBytes(4).toString("hex")}`,
          });
          if (!res.ok) { stats.actionFailures += 1; errors.push(`scale_in ${sym}: ${res.error}`); console.log(`ACTION FAIL scale_in ${sym}: ${res.error}`); }
          else {
            await waitFor(async () => Math.abs(await exchangeQty(sym)) === Number(newQty.toFixed(4)), 8000);
            const resized = await waitFor(async () => {
              const rows = await algos(sym);
              return rows.length === 2 && rows.every((r) => Number(r.quantity) === Number(newQty.toFixed(4)));
            }, 8000);
            if (!resized) mismatch(`scale_in ${sym}: stops did not resize to ${newQty}`);
          }
        } else if (hasPos && actionRoll < 48) {
          action = "scale_out";
          const p = liveState().positions.get(sym)!;
          const cur = Number(p.qty);
          const half = Number((Math.floor((cur / 2) / spec.stepQty) * spec.stepQty).toFixed(4));
          if (half >= spec.stepQty && Math.abs(cur - half) >= spec.stepQty) {
            const side: "BUY" | "SELL" = p.side === "long" ? "SELL" : "BUY";
            const newQty = Number((cur - half).toFixed(4));
            const res = await manager.fastPlaceOrder({
              symbol: sym, side, type: "MARKET", qty: String(half), clientOrderId: `x-AmC1cKnhs4sq-${crypto.randomBytes(4).toString("hex")}`,
            });
            if (!res.ok) { stats.actionFailures += 1; errors.push(`scale_out ${sym}: ${res.error}`); console.log(`ACTION FAIL scale_out ${sym}: ${res.error}`); }
            else {
              await waitFor(async () => Math.abs(await exchangeQty(sym)) === newQty, 8000);
              const resized = await waitFor(async () => {
                const rows = await algos(sym);
                return rows.length === 2 && rows.every((r) => Number(r.quantity) === newQty);
              }, 8000);
              if (!resized) mismatch(`scale_out ${sym}: stops did not resize to ${newQty}`);
            }
          } else {
            action = "noop_small";
          }
        } else if (hasPos && actionRoll < 62) {
          action = "close_position";
          const res = await manager.fastClosePosition(sym);
          if (!res.ok) { const gone = (await exchangeQty(sym)) === 0; if (gone) { await waitFor(async () => { const lp = liveState().positions.get(sym); return !lp || Number(lp.qty) === 0; }, 5000); } else { stats.actionFailures += 1; errors.push(`close ${sym}: ${res.error}`); console.log(`ACTION FAIL close ${sym}: ${res.error}`); } }
          else {
            const ok = await waitFor(async () => (await exchangeQty(sym)) === 0 && (await algos(sym)).length === 0, 10000);
            if (!ok) mismatch(`close ${sym}: not flat or algos left`);
          }
        } else if (actionRoll < 78) {
          action = "limit_place_cancel";
          const side: "BUY" | "SELL" = randInt(2) === 0 ? "BUY" : "SELL";
          const far = side === "BUY" ? m * 0.93 : m * 1.07;
          const price = far.toFixed(spec.priceDp);
          const id = `x-AmC1cKnhs4sl-${crypto.randomBytes(4).toString("hex")}`;
          const limitQty = sym === "BTCUSDT" ? "0.002" : "0.02";
          const res = await manager.fastPlaceOrder({
            symbol: sym, side, type: "LIMIT", qty: limitQty, price, clientOrderId: id,
          });
          if (!res.ok) { stats.actionFailures += 1; errors.push(`limit place ${sym}: ${res.error}`); console.log(`ACTION FAIL limit place ${sym}: ${res.error}`); }
          else {
            await sleep(400 + randInt(800));
            const cancel = await manager.fastCancelOrder(id, sym);
            if (!cancel.ok) { stats.actionFailures += 1; errors.push(`limit cancel ${sym}: ${cancel.error}`); console.log(`ACTION FAIL limit cancel ${sym}: ${cancel.error}`); }
            const gone = await waitFor(async () => (await openOrders()).every((o) => o.clientOrderId !== id), 6000);
            if (!gone) mismatch(`limit ${id} still open after cancel`);
          }
        } else if (hasPos && actionRoll < 90) {
          action = "tp_sl_modify";
          const p = liveState().positions.get(sym)!;
          const side: "BUY" | "SELL" = p.side === "long" ? "BUY" : "SELL";
          const ok = await protectPair(sym, side, 0.018 + Math.random() * 0.02);
          if (!ok) { stats.actionFailures += 1; errors.push(`modify protect ${sym} failed`); }
          else {
            const rows = await algos(sym);
            if (rows.length !== 2) mismatch(`modify ${sym}: ${rows.length} algos after modify`);
          }
        } else if (hasPos && actionRoll < 96) {
          action = "protect_remove_readd";
          const p = liveState().positions.get(sym)!;
          const rm = await manager.fastRemoveProtection(sym);
          if (!rm.ok) { stats.actionFailures += 1; errors.push(`remove protection ${sym}: ${rm.error}`); }
          else {
            await waitFor(async () => (await algos(sym)).length === 0, 6000);
            await sleep(500);
            const side: "BUY" | "SELL" = p.side === "long" ? "BUY" : "SELL";
            const ok = await protectPair(sym, side, 0.02 + Math.random() * 0.015);
            if (!ok) { stats.actionFailures += 1; errors.push(`re-protect ${sym} failed`); }
          }
        } else {
          action = hasPos ? "hold_protected" : "noop_flat";
        }
      } catch (err) {
        stats.actionFailures += 1;
        errors.push(`${action} ${sym}: ${String(err).slice(0, 160)}`);
      }
      bump(action);
      try {
        const lp = liveState().positions.get(sym);
        const exA = (await algos(sym)).map((r) => `${algoType(r) || "?"}:${r.side ?? "?"}:${r.quantity}`).join("|");
        const loA = [...liveState().openOrders.values()]
          .filter((o) => o.symbol === sym && o.kind === "algo")
          .map((o) => `${o.type}:${o.side}:${o.origQty}:${o.status}`)
          .join("|");
        console.log(`ACT ${new Date().toISOString()} iter=${iter} ${action} ${sym} ex=${await exchangeQty(sym)} loc=${lp ? `${lp.side}:${lp.qty}` : "-"} exAlgos=[${exA}] locAlgos=[${loA}]`);
      } catch (logErr) {
        console.log(`ACT log error iter=${iter}: ${String(logErr).slice(0, 120)}`);
      }
      if (iter % 3 === 0 || action === "close_position" || action === "open_market") {
        await checkInvariants(`iter ${iter} ${action}`);
      }
      if (iter % 10 === 0) {
        console.log(`[${new Date().toISOString()}] iter=${iter} remaining=${Math.round((deadline - Date.now()) / 1000)}s actions=${JSON.stringify(stats.actions)} failures=${stats.actionFailures} mismatches=${stats.mismatches.length}`);
      }
      const waitMs = Math.min(remainingMs, 3000 + randInt(5000));
      if (waitMs > 0) await sleep(waitMs);
    }

    // Final cleanup and checks.
    await cleanupAll();
    await sleep(2500);
    const finalChecks: Record<string, unknown> = {};
    let finalOk = true;
    for (const sym of Object.keys(SPECS) as Sym[]) {
      const rows = await algos(sym);
      const qty = await exchangeQty(sym);
      if (rows.some((r) => r.clientAlgoId)) await waitFor(async () => (await algos(sym)).length === 0, 6000);
      const after = await algos(sym);
      finalChecks[sym] = { exchangePosition: qty, exchangeAlgos: after.length, statePosition: liveState().positions.get(sym)?.qty ?? 0 };
      if (qty !== 0 || after.length !== 0) finalOk = false;
    }
    const regular = await openOrders();
    const stateOrders = [...liveState().openOrders.values()];
    const stateRegular = stateOrders.filter((o) => o.kind !== "algo");
    finalChecks.regularOrders = { exchange: regular.length, state: stateRegular.length };
    finalChecks.algosState = stateOrders.filter((o) => o.kind === "algo").map((o) => ({ symbol: o.symbol, id: o.clientOrderId }));
    finalChecks.statePositions = [...liveState().positions.keys()];
    finalChecks.stateOrders = stateOrders.map((o) => ({ symbol: o.symbol, id: o.clientOrderId, kind: o.kind }));
    if (regular.length !== 0 || stateRegular.length !== 0 || stateOrders.length !== 0 || liveState().positions.size !== 0) finalOk = false;

    const summary = {
      ...stats,
      finishedAt: new Date().toISOString(),
      iterations: iter,
      finalOk,
      finalChecks,
      errorSamples: errors.slice(0, 30),
      errorCount: errors.length,
    };
    const outDir = "C:/Users/PC/maws-reports/stage4";
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "soak-result.json"), JSON.stringify(summary, null, 2));
    console.log("SOAK RESULT", JSON.stringify({
      iterations: iter, actions: stats.actions, actionFailures: stats.actionFailures,
      mismatches: stats.mismatches, invariantChecks: stats.invariantChecks, invariantFailures: stats.invariantFailures,
      maxAlgos: stats.maxAlgos, maxOpenOrders: stats.maxOpenOrders, finalOk, finalChecks,
      errorSamples: errors.slice(0, 10),
    }));
    return finalOk && stats.mismatches.length === 0 && stats.actionFailures === 0 ? 0 : 1;
  } catch (err) {
    console.error("Soak script error:", err);
    return 1;
  } finally {
    await cleanupAll().catch(() => undefined);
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
