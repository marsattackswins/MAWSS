/**
 * Duplicate stream events must not create duplicate order_events rows and must
 * not re-emit updates. A failed row stays retryable (processed = 0).
 */

import { BinanceLiveManager } from "@/lib/server/binance/manager";
import { liveState } from "@/lib/server/binance/state";
import { getDb } from "@/lib/server/db/connection";
import { FakeHttp, freshEnv, installFakes, jsonRes, makeCfg, orderEvent } from "./helpers";

function setup() {
  const cfg = freshEnv(makeCfg());
  const http = new FakeHttp();
  installFakes(http);
  const manager = new BinanceLiveManager(cfg);
  manager.rest.setTransportForTests(http);
  (manager as unknown as { status: string }).status = "ready";
  (manager as unknown as { lifecycleGeneration: number }).lifecycleGeneration += 1;
  http.route("/fapi/v1/openOrders", () => jsonRes([]));
  http.route("/fapi/v1/openAlgoOrders", () => jsonRes([]));
  const processEvent = (event: unknown) => {
    const fn = (manager as unknown as { processEvent(ev: unknown): unknown }).processEvent.bind(manager);
    return fn(event);
  };
  return { manager, http, processEvent };
}

test("a re-sent stream event is stored once and does not re-emit updates", async () => {
  const h = setup();
  const event = orderEvent({
    clientOrderId: "dup-event",
    orderId: 900,
    tradeId: 8001,
    status: "FILLED",
    lastFilledQty: "0.001",
    cumQty: "0.001",
    lastFilledPrice: "50000",
    E: 1_700_000_000_000,
  });
  try {
    await h.processEvent(event);
    // Same execution re-sent with a different wrapper time still matches the
    // semantic dedupe key.
    await h.processEvent({ ...event, E: 1_700_000_005_000 });

    const rows = getDb()
      .prepare(`SELECT COUNT(*) AS n FROM order_events WHERE client_order_id = ? AND source = 'stream'`)
      .get("dup-event") as { n: number };
    expect(rows.n).toBe(1);
    const processed = getDb()
      .prepare(`SELECT processed FROM order_events WHERE client_order_id = ?`)
      .get("dup-event") as { processed: number };
    expect(processed.processed).toBe(1);
    expect(liveState().fills).toHaveLength(1);
    const fills = getDb().prepare(`SELECT COUNT(*) AS n FROM fills_log WHERE trade_id = ?`).get("8001") as { n: number };
    expect(fills.n).toBe(1);
  } finally {
    (h.manager as unknown as { clearTimers(): void }).clearTimers();
  }
});

test("a failed stream event stays unprocessed and a re-sent copy retries the same row", async () => {
  const h = setup();
  const event = orderEvent({
    clientOrderId: "retry-dedupe",
    orderId: 901,
    tradeId: 8002,
    status: "FILLED",
    lastFilledQty: "0.001",
    cumQty: "0.001",
    lastFilledPrice: "50000",
  });
  try {
    getDb().exec(`CREATE TRIGGER fail_fill_insert BEFORE INSERT ON fills_log BEGIN SELECT RAISE(ABORT, 'forced fill failure'); END`);
    expect(() => h.processEvent(event)).toThrow();

    const afterFailure = getDb()
      .prepare(`SELECT COUNT(*) AS n, MIN(processed) AS processed FROM order_events WHERE dedupe_key IS NOT NULL AND client_order_id = ?`)
      .get("retry-dedupe") as { n: number; processed: number };
    expect(afterFailure.n).toBe(1);
    expect(afterFailure.processed).toBe(0);

    getDb().exec(`DROP TRIGGER fail_fill_insert`);
    await h.processEvent(event);

    const afterRetry = getDb()
      .prepare(`SELECT COUNT(*) AS n, MIN(processed) AS processed FROM order_events WHERE client_order_id = ?`)
      .get("retry-dedupe") as { n: number; processed: number };
    expect(afterRetry.n).toBe(1);
    expect(afterRetry.processed).toBe(1);
  } finally {
    getDb().exec(`DROP TRIGGER IF EXISTS fail_fill_insert`);
    (h.manager as unknown as { clearTimers(): void }).clearTimers();
  }
});
