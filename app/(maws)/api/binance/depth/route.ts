import type { NextRequest } from "next/server";
import { BINANCE_FAPI_REST } from "@/lib/market/binance-intervals";
import { mapUpstreamError, upstreamErrorResponse } from "@/lib/server/validation/proxy-error";
import { serverConfig } from "@/lib/server/env/config";
import { resolveOperatorSession } from "@/lib/server/auth/session-guard";
import { canReadPublicDataWithoutSession } from "@/lib/server/auth/local-dev";

export const dynamic = "force-dynamic";

/**
 * Read-only proxy for Binance's order book snapshot — the first paint for the
 * DOM ladder. Public market data only; it can never place, cancel or query an
 * order or an account.
 *
 * GET /api/binance/depth?symbol=BTCUSDT&limit=20
 *
 * Binance accepts only these limits for `/fapi/v1/depth`:
 * 5, 10, 20, 50, 100, 500 and 1000.
 * https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Order-Book
 */

const VALID_LIMITS = new Set([5, 10, 20, 50, 100, 500, 1000]);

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

  const limit = Number(sp.get("limit") ?? "20");
  if (!VALID_LIMITS.has(limit)) {
    return Response.json({ error: "Invalid limit" }, { status: 400 });
  }

  const url = new URL(`${BINANCE_FAPI_REST}/fapi/v1/depth`);
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("limit", String(limit));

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
