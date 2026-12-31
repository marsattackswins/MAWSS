#!/usr/bin/env tsx

/**
 * Stage 2 fast-path testnet check (NOT part of CI).
 *
 * Places and cancels 20 small LIMIT orders through the fast order service on
 * Binance Demo Trading and prints latencies for each order:
 *   click -> sent : call start -> exchange submit begins
 *   sent  -> ack  : submit begins -> exchange response received
 *   ack   -> UI   : response received -> order visible in local state
 *
 * Safety:
 *  - Refuses unless the config resolves to testnet with demo endpoints.
 *  - Uses a temp DB path; never touches .maws.
 *  - Uses process.env only (loads .env.integration / .env.local silently).
 *  - LIMIT BUY orders sit 5% below mark, so they rest and never fill; each is
 *    cancelled right after the place result.
 *
 * Usage: npx tsx scripts/fast-stage2-testnet.ts [--count 20]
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

// tsx runs outside Next, where `server-only` throws on import. Point it at the
// empty Jest stub before the server modules load.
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

interface Timing {
  sentAt: number;
  ackAt: number;
}

const timings = new Map<string, Timing>();

function roundToTick(price: number, tick: number): string {
  const steps = Math.floor(price / tick);
  return (steps * tick).toFixed(2);
}

function stats(values: number[]): string {
  if (values.length === 0) return "n/a";
  const sorted = [...values].sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  const median = sorted[Math.floor(sorted.length / 2)];
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  return `min ${min} / median ${median} / avg ${avg.toFixed(1)} / max ${max} ms`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<number> {
  const {
    resetDbForTests, resetServerConfigForTests, resetClockForTests, resetLiveStateForTests,
    liveState, resetBrokerClientsForTests, BinanceLiveManager, resetLiveManagerForTests,
    setRuntime, RUNTIME_KEYS, loadTestnetConfig, assertTestnetSafety,
  } = await loadServerModules();
  const rawCount = process.argv.indexOf("--count");
  const count = rawCount >= 0 ? Number(process.argv[rawCount + 1]) : 20;
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    console.error("--count must be an integer between 1 and 50");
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
    dbPath: path.join(os.tmpdir(), `maws-fast-stage2-${crypto.randomBytes(6).toString("hex")}.db`),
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

  // Wrap the kept-alive connector so the script can see sent/ack boundaries.
  const channel = (manager as unknown as { fastOrderChannel: { client: Record<string, unknown> } | null }).fastOrderChannel;
  if (!channel) {
    console.error("Fast order channel was not created (fastExecution not active)");
    return 1;
  }
  const client = channel.client;
  for (const key of ["submitNewOrder", "cancelOrder"]) {
    const orig = (client[key] as (...args: unknown[]) => Promise<unknown>).bind(client);
    client[key] = async (params: Record<string, unknown>) => {
      const id = String(params.newClientOrderId ?? params.origClientOrderId ?? "");
      const sentAt = Date.now();
      try {
        return await orig(params);
      } finally {
        const entry = timings.get(id) ?? { sentAt, ackAt: 0 };
        entry.sentAt = sentAt;
        entry.ackAt = Date.now();
        timings.set(id, entry);
      }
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

  const markRes = await fetch(`https://demo-fapi.binance.com/fapi/v1/premiumIndex?symbol=${SYMBOL}`);
  if (!markRes.ok) {
    console.error(`Mark price fetch failed: ${markRes.status}`);
    manager.stop();
    return 1;
  }
  const mark = Number(((await markRes.json()) as { markPrice?: string }).markPrice);
  if (!Number.isFinite(mark) || mark <= 0) {
    console.error("Bad mark price");
    manager.stop();
    return 1;
  }
  const price = roundToTick(mark * 0.95, 0.1);
  console.log(`Symbol ${SYMBOL} qty ${QTY} limit price ${price} (mark ${mark})`);

  const runId = crypto.randomBytes(4).toString("hex");
  const rows: {
    i: number;
    id: string;
    ok: boolean;
    clickToSent: number | null;
    sentToAck: number | null;
    ackToUi: number | null;
    total: number | null;
    error?: string;
  }[] = [];
  let failures = 0;
  let placeFailures = 0;
  let cancelFailures = 0;

  for (let i = 1; i <= count; i += 1) {
    const clientOrderId = `x-AmC1cKnhs2-${runId}-${String(i).padStart(2, "0")}`;
    const t0 = Date.now();
    const placed = await manager.fastPlaceOrder({
      symbol: SYMBOL,
      side: "BUY",
      type: "LIMIT",
      qty: QTY,
      price,
      clientOrderId,
    });
    const placeDone = Date.now();
    const placeTiming = timings.get(clientOrderId);
    const uiVisible = placed.ok && liveState().orders.has(clientOrderId);
    const ackToUi = placeTiming && uiVisible ? Math.max(0, placeDone - placeTiming.ackAt) : null;
    const clickToSent = placeTiming && placed.ok ? placeTiming.sentAt - t0 : null;
    const sentToAck = placeTiming && placed.ok ? placeTiming.ackAt - placeTiming.sentAt : null;

    if (!placed.ok) {
      placeFailures += 1;
      failures += 1;
      rows.push({ i, id: clientOrderId, ok: false, clickToSent: null, sentToAck: null, ackToUi: null, total: null, error: placed.error });
      console.log(`#${String(i).padStart(2, "0")} PLACE FAIL ${clientOrderId}: ${placed.error}`);
      continue;
    }

    const tCancel = Date.now();
    const canceled = await manager.fastCancelOrder(clientOrderId, SYMBOL);
    const cancelDone = Date.now();
    const cancelTiming = timings.get(clientOrderId);
    const cancelSentToAck = cancelTiming ? cancelTiming.ackAt - cancelTiming.sentAt : null;
    const cancelVisible = liveState().orders.get(clientOrderId)?.status === "CANCELED";
    if (!canceled.ok) {
      cancelFailures += 1;
      failures += 1;
      rows.push({
        i, id: clientOrderId, ok: false, clickToSent, sentToAck, ackToUi, total: placeDone - t0,
        error: `cancel failed: ${canceled.error}`,
      });
      console.log(`#${String(i).padStart(2, "0")} CANCEL FAIL ${clientOrderId}: ${canceled.error}`);
      continue;
    }
    rows.push({ i, id: clientOrderId, ok: true, clickToSent, sentToAck, ackToUi, total: placeDone - t0 });
    console.log(
      `#${String(i).padStart(2, "0")} ok ${clientOrderId} ` +
      `click->sent ${clickToSent} ms | sent->ack ${sentToAck} ms | ack->UI ${ackToUi} ms | ` +
      `place total ${placeDone - t0} ms | cancel sent->ack ${cancelSentToAck} ms | ` +
      `cancel ack->UI ${cancelDone - tCancel} ms | state ${cancelVisible ? "CANCELED" : "NOT VISIBLE"}`,
    );
    if (!uiVisible || !cancelVisible) {
      failures += 1;
      console.log(`#${String(i).padStart(2, "0")} STATE FAIL: local state did not reflect the order`);
    }
  }

  // Cleanup any order that was placed but not cancelled.
  const leftovers = Array.from(liveState().openOrders.values()).filter((o) => o.clientOrderId.startsWith(`x-AmC1cKnhs2-${runId}-`));
  for (const o of leftovers) {
    await manager.fastCancelOrder(o.clientOrderId, o.symbol).catch(() => null);
  }

  const okRows = rows.filter((r) => r.ok && r.clickToSent != null && r.sentToAck != null);
  console.log("\n=== Stage 2 fast testnet summary ===");
  console.log(`orders: ${count}, ok: ${okRows.length}, place failures: ${placeFailures}, cancel failures: ${cancelFailures}, other failures: ${failures - placeFailures - cancelFailures}`);
  console.log(`click->sent : ${stats(okRows.map((r) => r.clickToSent as number))}`);
  console.log(`sent->ack   : ${stats(okRows.map((r) => r.sentToAck as number))}`);
  console.log(`ack->UI     : ${stats(okRows.map((r) => r.ackToUi ?? 0))}`);
  console.log(`place total : ${stats(okRows.map((r) => r.total as number))}`);
  console.log(`leftover orders from this run: ${leftovers.length}`);

  manager.stop();
  return failures === 0 && okRows.length === count ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
