import type { NextRequest } from "next/server";
import { BINANCE_FAPI_REST } from "@/lib/market/binance-intervals";
import { mapUpstreamError, upstreamErrorResponse } from "@/lib/server/validation/proxy-error";
import { serverConfig } from "@/lib/server/env/config";
import { resolveOperatorSession } from "@/lib/server/auth/session-guard";
import { canReadPublicDataWithoutSession } from "@/lib/server/auth/local-dev";

export const dynamic = "force-dynamic";

/**
 * Read-only proxy for Binance's Compressed/Aggregate Trades List — the REST
 * backfill for the order-flow tape and delta views. Public market data only;
 * this route can never place, cancel or query an order or an account.
 *
 * GET /api/binance/aggTrades?symbol=BTCUSDT&startTime=…&limit=1000
 *
 * Rules from Binance's docs
 * (https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List):
 * `limit` max 1000, `fromId` is INCLUSIVE, `startTime`/`endTime` are
 * INCLUSIVE, and `fromId` must not be combined with `startTime`/`endTime`
 * (Binance warns the response can time out). When both timestamps are sent the
 * span must be under one hour.
 */

const MAX_LIMIT = 1000;
const MAX_SPAN_MS = 60 * 60 * 1000;

function parseStrictPositiveInt(value: string | null, min: number, max: number): number | null {
  if (value === null) return null;
  if (value === "" || !/^\d+$/.test(value)) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isSafeInteger(num)) return null;
  if (num < min || num > max) return null;
  return num;
}

function parseStrictTimestamp(value: string | null): number | null {
  if (value === null) return null;
  if (value === "" || !/^\d+$/.test(value)) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isSafeInteger(num) || num < 0) return null;
  return num;
}

export async function GET(req: NextRequest) {
  let cfg;
  try {
    cfg = serverConfig();
  } catch {
    return Response.json({ error: "Service unavailable" }, { status: 503 });
  }
  if (!resolveOperatorSession(req.headers.get("cookie"), cfg) && !canReadPublicDataWithoutSession(req)) {
    return Response.json(
      { error: { code: "unauthenticated", message: "Sign in required" } },
      { status: 401 },
    );
  }

  const sp = req.nextUrl.searchParams;
  const symbol = (sp.get("symbol") ?? "").toUpperCase();
  if (!/^[A-Z0-9]{4,32}$/.test(symbol)) {
    return Response.json({ error: "Invalid symbol" }, { status: 400 });
  }

  const limitParam = sp.get("limit");
  let limit = 500;
  if (limitParam !== null) {
    const parsed = parseStrictPositiveInt(limitParam, 1, MAX_LIMIT);
    if (parsed === null) return Response.json({ error: "Invalid limit" }, { status: 400 });
    limit = parsed;
  }

  const fromIdParam = sp.get("fromId");
  let fromId: number | undefined;
  if (fromIdParam !== null) {
    const parsed = parseStrictPositiveInt(fromIdParam, 0, Number.MAX_SAFE_INTEGER);
    if (parsed === null) return Response.json({ error: "Invalid fromId" }, { status: 400 });
    fromId = parsed;
  }

  const startTimeParam = sp.get("startTime");
  let startTime: number | undefined;
  if (startTimeParam !== null) {
    const parsed = parseStrictTimestamp(startTimeParam);
    if (parsed === null) return Response.json({ error: "Invalid startTime" }, { status: 400 });
    startTime = parsed;
  }

  const endTimeParam = sp.get("endTime");
  let endTime: number | undefined;
  if (endTimeParam !== null) {
    const parsed = parseStrictTimestamp(endTimeParam);
    if (parsed === null) return Response.json({ error: "Invalid endTime" }, { status: 400 });
    endTime = parsed;
  }

  // Binance: send either fromId or the time window, never both.
  if (fromId !== undefined && (startTime !== undefined || endTime !== undefined)) {
    return Response.json({ error: "Send fromId or a time window, not both" }, { status: 400 });
  }
  if (startTime !== undefined && endTime !== undefined && startTime >= endTime) {
    return Response.json({ error: "Invalid time range" }, { status: 400 });
  }
  if (
    startTime !== undefined &&
    endTime !== undefined &&
    endTime - startTime > MAX_SPAN_MS
  ) {
    return Response.json({ error: "Time range must be under one hour" }, { status: 400 });
  }

  const url = new URL(`${BINANCE_FAPI_REST}/fapi/v1/aggTrades`);
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("limit", String(limit));
  if (fromId !== undefined) url.searchParams.set("fromId", String(fromId));
  if (startTime !== undefined) url.searchParams.set("startTime", String(startTime));
  if (endTime !== undefined) url.searchParams.set("endTime", String(endTime));

  try {
    const res = await fetch(url.toString(), {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) return mapUpstreamError(res.status);
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return upstreamErrorResponse();
  }
}
