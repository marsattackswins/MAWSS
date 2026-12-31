#!/usr/bin/env tsx

/**
 * Stage 3 fast TP/SL testnet check (NOT part of CI).
 *
 * On Binance Demo Trading, for 20 rounds:
 *   1. place TP and SL on an existing position (algo conditional orders)
 *   2. drag/modify TP and SL (new order first, ack, then cancel old)
 *   3. cancel TP and SL and confirm they are gone
 * Then close the position with TP/SL present and confirm stops are cancelled
 * only after the close fill.
 *
 * Safety:
 *  - Refuses unless the config resolves to testnet with demo endpoints.
 *  - Uses a temp DB path; never touches .maws or .env files directly.
 *  - Always tries to clean up the position and stops it created.
 *
 * Usage: npx tsx scripts/fast-stage3-testnet.ts [--rounds 20]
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

const SYMBOL = "BTCUSDT";
const QTY = "0.002";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function stats(values: number[]): string {
  if (values.length === 0) return "n/a";
  const sorted = [...values].sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  const median = sorted[Math.floor(sorted.length / 2)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  return `min ${min} / median ${median} / p95 ${p95} / avg ${avg.toFixed(1)} / max ${max} ms`;
}

async function fetchMark(): Promise<number> {
  const res = await fetch(`https://demo-fapi.binance.com/fapi/v1/premiumIndex?symbol=${SYMBOL}`);
  if (!res.ok) throw new Error(`mark price fetch failed: ${res.status}`);
  const mark = Number(((await res.json()) as { markPrice?: string }).markPrice);
  if (!Number.isFinite(mark) || mark <= 0) throw new Error("bad mark price");
  return mark;
}

async function main(): Promise<number> {
  const {
    resetDbForTests, resetServerConfigForTests, resetClockForTests, resetLiveStateForTests,
    liveState, resetBrokerClientsForTests, BinanceLiveManager, resetLiveManagerForTests,
    setRuntime, RUNTIME_KEYS, loadTestnetConfig, assertTestnetSafety,
  } = await loadServerModules();
  const rawRounds = process.argv.indexOf("--rounds");
  const rounds = rawRounds >= 0 ? Number(process.argv[rawRounds + 1]) : 20;
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50) {
    console.error("--rounds must be an integer between 1 and 50");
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
    dbPath: path.join(os.tmpdir(), `maws-fast-stage3-${crypto.randomBytes(6).toString("hex")}.db`),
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
    console.error("Fast order channel was not created (fastExecution not active)");
    return 1;
  }
  const client = channel.client as unknown as {
    getPositionsV3(params: { symbol: string }): Promise<Array<{ positionAmt?: string }>>;
    getOpenAlgoOrders(params: { symbol: string }): Promise<Array<{ clientAlgoId?: string }>>;
    submitNewAlgoOrder: (params?: Record<string, unknown>) => Promise<unknown>;
    submitNewOrder: (params?: Record<string, unknown>) => Promise<unknown>;
    cancelAlgoOrder: (params?: Record<string, unknown>) => Promise<unknown>;
    getOpenAlgoOrdersRaw?: never;
  };
  const rawClient = channel.client as unknown as Record<string, unknown>;

  // Record the transport call order so the script can prove new-before-cancel.
  const callLog: string[] = [];
  for (const key of ["submitNewAlgoOrder", "cancelAlgoOrder", "getOpenAlgoOrders"]) {
    const orig = (rawClient[key] as (...args: unknown[]) => Promise<unknown>).bind(rawClient);
    rawClient[key] = async (params?: Record<string, unknown>) => {
      callLog.push(key === "submitNewAlgoOrder" ? "submit" : key === "cancelAlgoOrder" ? "cancel" : "open");
      return orig(params);
    };
  }

  console.log("Starting manager on testnet...");
  await manager.ensureStarted();
  const waitStart = Date.now();
  while (!manager.tradeGate().canTrade) {
    if (Date.now() - waitStart > 90_000) {
      console.error(`Gate did not open in 90 s: ${JSON.stringify(manager.tradeGate())}`);
      manager.stop();
      return 1;
    }
    await sleep(200);
  }
  console.log(`Gate open after ${Date.now() - waitStart} ms`);

  // Refuse if the account already has a position: never manage a position we did not open.
  const existing = await client.getPositionsV3({ symbol: SYMBOL } as never).catch(() => null) as
    | Array<{ positionAmt?: string }>
    | null;
  if (existing && existing.some((p) => Number(p.positionAmt) !== 0)) {
    console.error("Account already has an open BTCUSDT position. Close it first; refusing to touch it.");
    manager.stop();
    return 1;
  }

  const mark = await fetchMark();
  const entrySide = "BUY";
  console.log(`Opening ${SYMBOL} ${entrySide} MARKET qty ${QTY} (mark ${mark})...`);
  const entry = await manager.fastPlaceOrder({
    symbol: SYMBOL,
    side: entrySide,
    type: "MARKET",
    qty: QTY,
    clientOrderId: `x-AmC1cKnhs3-${crypto.randomBytes(3).toString("hex")}`,
  });
  if (!entry.ok) {
    console.error(`Entry failed: ${entry.error}`);
    manager.stop();
    return 1;
  }
  console.log("Entry placed:", JSON.stringify({ ok: entry.ok, status: entry.status }));

  // Wait for the local position to show the entry fill (from user stream / REST).
  const posStart = Date.now();
  while (!liveState().positions.get(SYMBOL)) {
    if (Date.now() - posStart > 15_000) {
      console.error("Position did not appear in local state after entry");
      await manager.fastClosePosition(SYMBOL).catch(() => null);
      manager.stop();
      return 1;
    }
    await sleep(100);
  }
  const entryPrice = Number(liveState().positions.get(SYMBOL)?.entryPrice) || mark;
  console.log(`Local position ready after ${Date.now() - posStart} ms at entry ${entryPrice}`);

  const placeMs: number[] = [];
  const modifyMs: number[] = [];
  const cancelMs: number[] = [];
  let failures = 0;
  let checks = 0;

  const legOrders = (type: "TAKE_PROFIT_MARKET" | "STOP_MARKET", side: "BUY" | "SELL") =>
    [...liveState().openOrders.values()].filter((o) => o.symbol === SYMBOL && o.type === type && o.kind === "algo" && o.side === side);

  const fail = (msg: string) => {
    failures += 1;
    console.log(`FAIL: ${msg}`);
  };

  try {
    for (let i = 1; i <= rounds; i += 1) {
      checks += 1;
      const m = await fetchMark();
      const tpPrice = round1(m * 1.03);
      const slPrice = round1(m * 0.97);
      const tp2Price = round1(m * 1.035);
      const sl2Price = round1(m * 0.965);

      // 1) Place TP and SL (no existing protection on round 1; after cancel rounds there is none either).
      const tPlace = Date.now();
      const placed = await manager.fastProtect(SYMBOL, String(tpPrice), String(slPrice));
      const placeDone = Date.now() - tPlace;
      const tpCount = legOrders("TAKE_PROFIT_MARKET", "SELL").length;
      const slCount = legOrders("STOP_MARKET", "SELL").length;
      const tpVisible = legOrders("TAKE_PROFIT_MARKET", "SELL").some((o) => Number(o.stopPrice) === tpPrice);
      const slVisible = legOrders("STOP_MARKET", "SELL").some((o) => Number(o.stopPrice) === slPrice);
      if (!placed.ok || !placed.tp?.ok || !placed.sl?.ok || tpCount !== 1 || slCount !== 1 || !tpVisible || !slVisible) {
        fail(`round ${i} place: ok=${placed.ok} tp=${JSON.stringify(placed.tp)} sl=${JSON.stringify(placed.sl)} tpCount=${tpCount} slCount=${slCount} tpVisible=${tpVisible} slVisible=${slVisible}`);
      } else {
        placeMs.push(placeDone);
      }

      // 2a) Drag/modify TP: new order first, then cancel old.
      callLog.length = 0;
      const tTp = Date.now();
      const tpMod = await manager.fastProtect(SYMBOL, String(tp2Price));
      const tpModDone = Date.now() - tTp;
      const tpNew = legOrders("TAKE_PROFIT_MARKET", "SELL");
      const tpOrderOk = tpMod.ok && tpMod.tp?.ok === true && tpMod.tp.error == null
        && tpNew.length === 1 && Number(tpNew[0].stopPrice) === tp2Price
        && callLog.indexOf("submit") >= 0 && callLog.indexOf("cancel") > callLog.indexOf("submit");
      if (!tpOrderOk) {
        fail(`round ${i} modify TP: ${JSON.stringify(tpMod)} calls=${callLog.join(",")} open=${JSON.stringify(tpNew.map((o) => o.stopPrice))}`);
      } else {
        modifyMs.push(tpModDone);
      }

      // 2b) Drag/modify SL: new order first, then cancel old.
      callLog.length = 0;
      const tSl = Date.now();
      const slMod = await manager.fastProtect(SYMBOL, undefined, String(sl2Price));
      const slModDone = Date.now() - tSl;
      const slNew = legOrders("STOP_MARKET", "SELL");
      const slOrderOk = slMod.ok && slMod.sl?.ok === true && slMod.sl.error == null
        && slNew.length === 1 && Number(slNew[0].stopPrice) === sl2Price
        && callLog.indexOf("submit") >= 0 && callLog.indexOf("cancel") > callLog.indexOf("submit");
      if (!slOrderOk) {
        fail(`round ${i} modify SL: ${JSON.stringify(slMod)} calls=${callLog.join(",")} open=${JSON.stringify(slNew.map((o) => o.stopPrice))}`);
      } else {
        modifyMs.push(slModDone);
      }

      // 3) Cancel TP and SL and confirm gone.
      const tCancel = Date.now();
      const removed = await manager.fastRemoveProtection(SYMBOL);
      const cancelDone = Date.now() - tCancel;
      const afterCount = legOrders("TAKE_PROFIT_MARKET", "SELL").length + legOrders("STOP_MARKET", "SELL").length;
      if (!removed.ok || afterCount !== 0) {
        fail(`round ${i} cancel: ${JSON.stringify(removed)} remaining=${afterCount}`);
      } else {
        cancelMs.push(cancelDone);
      }

      if (i === 1 || i === rounds || i % 5 === 0) {
        console.log(
          `#${String(i).padStart(2, "0")} place ${placeDone} ms | modify TP ${tpModDone} ms SL ${slModDone} ms | cancel ${cancelDone} ms | open stops ${afterCount}`,
        );
      }
    }

    // Close with stops present: close first, cancel stops only after fill is confirmed.
    const m = await fetchMark();
    const tpPrice = round1(m * 1.03);
    const slPrice = round1(m * 0.97);
    const guard = await manager.fastProtect(SYMBOL, String(tpPrice), String(slPrice));
    if (!guard.ok) {
      fail(`close-with-stops: could not place stops first: ${JSON.stringify(guard)}`);
    } else {
      callLog.length = 0;
      const tClose = Date.now();
      const closed = await manager.fastClosePosition(SYMBOL);
      const closeDone = Date.now() - tClose;
      let flat = false;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const exPos = await client.getPositionsV3({ symbol: SYMBOL } as never).catch(() => null) as
          | Array<{ positionAmt?: string }>
          | null;
        flat = !!exPos && exPos.every((p) => Number(p.positionAmt) === 0);
        if (flat) break;
        await sleep(150);
      }
      const stopsLeft = [...liveState().openOrders.values()].filter((o) => o.symbol === SYMBOL && o.kind === "algo").length;
      const exAlgo = await client.getOpenAlgoOrders({ symbol: SYMBOL } as never).catch(() => null) as unknown[] | null;
      console.log(
        `close with stops: ok=${closed.ok} ${closeDone} ms | exchange flat=${flat} | local stops left=${stopsLeft} | exchange open algos=${exAlgo ? exAlgo.length : "n/a"} | calls=${callLog.join(",")}`,
      );
      if (!closed.ok || !flat || stopsLeft !== 0 || (exAlgo && exAlgo.length !== 0)) {
        fail(`close-with-stops: ${JSON.stringify(closed)} flat=${flat} stopsLeft=${stopsLeft} exAlgo=${exAlgo?.length}`);
      }
    }
  } finally {
    // Best-effort cleanup: cancel protective orders, then close any remaining position.
    try {
      await manager.fastRemoveProtection(SYMBOL).catch(() => null);
      const st = liveState().positions.get(SYMBOL);
      if (st && Number(st.qty) !== 0) await manager.fastClosePosition(SYMBOL).catch(() => null);
      const openAlgo = await client.getOpenAlgoOrders({ symbol: SYMBOL } as never).catch(() => null) as Array<{ clientAlgoId?: string }> | null;
      for (const a of openAlgo ?? []) await client.cancelAlgoOrder({ clientAlgoId: a.clientAlgoId } as never).catch(() => null);
      const exPos = await client.getPositionsV3({ symbol: SYMBOL } as never).catch(() => null) as
        | Array<{ positionAmt?: string }>
        | null;
      const net = (exPos ?? []).reduce((s, p) => s + Number(p.positionAmt), 0);
      if (net !== 0) {
        console.log(`cleanup: flattening leftover exchange position ${net}`);
        await client.submitNewOrder({
          symbol: SYMBOL,
          side: net > 0 ? "SELL" : "BUY",
          type: "MARKET",
          quantity: String(Math.abs(net)),
          newClientOrderId: `x-AmC1cKnhcl-${crypto.randomBytes(3).toString("hex")}`,
        } as never).catch((e: Error) => console.log(`cleanup flatten error: ${e.message}`));
        await sleep(600);
      }
      const exPosAfter = await client.getPositionsV3({ symbol: SYMBOL } as never).catch(() => null) as
        | Array<{ positionAmt?: string }>
        | null;
      const exAlgo = await client.getOpenAlgoOrders({ symbol: SYMBOL } as never).catch(() => null) as unknown[] | null;
      console.log(
        `cleanup: exchange position ${exPosAfter ? exPosAfter.map((p) => p.positionAmt).join(",") || "flat" : "n/a"} | exchange open algos ${exAlgo ? exAlgo.length : "n/a"}`,
      );
    } catch (err) {
      console.log(`cleanup error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log("\n=== Stage 3 fast TP/SL testnet summary ===");
  console.log(`rounds: ${rounds}, checks: ${checks}, failures: ${failures}`);
  console.log(`place TP+SL (click->visible) : ${stats(placeMs)}`);
  console.log(`modify leg (release->confirmed, new ack + cancel old) : ${stats(modifyMs)}`);
  console.log(`cancel TP+SL (click->gone)   : ${stats(cancelMs)}`);

  manager.stop();
  return failures === 0 && placeMs.length === rounds && modifyMs.length === rounds * 2 && cancelMs.length === rounds ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
