import { audit } from "@/lib/server/audit/log";
import { getBroker } from "@/lib/server/broker/factory";
import { serverConfig } from "@/lib/server/env/config";
import { authenticate, isAuthFailure, jsonError, jsonOk, readJson } from "@/lib/server/http/guards";
import { runBrokerMutation } from "@/lib/server/response/broker-mutation";
import { withMutationLog } from "@/lib/server/log/request-log";
import { observeLiveMutationLatency, LIVE_MUTATION_OPERATIONS } from "@/lib/server/metrics/collector";
import { checkRateLimit, recordRequest, rateLimitedResponse } from "@/lib/server/rate-limit";
import { assertProfileMutationRequest, ProfileCoordinatorError, profileCoordinator, profileErrorStatus } from "@/lib/server/profile/coordinator";
import { fastStatePayload, publishFastState } from "@/lib/server/binance/fast/state-push";

export const dynamic = "force-dynamic";

interface SubmitBody {
  symbol?: unknown;
  side?: unknown;
  type?: unknown;
  qty?: unknown;
  price?: unknown;
  stopPrice?: unknown;
  reduceOnly?: unknown;
  leverage?: unknown;
  clientOrderId?: unknown;
}

const VALID_SIDE = new Set(["BUY", "SELL"]);
const VALID_TYPE = new Set(["MARKET", "LIMIT", "STOP_MARKET"]);

export async function POST(req: Request): Promise<Response> {
  return withMutationLog(req, async (logCtx) => {
    let cfg;
    try {
      cfg = serverConfig();
    } catch {
      return jsonError(503, "config", "Server configuration invalid");
    }
    const ctx = authenticate(req, cfg);
    if (isAuthFailure(ctx)) return ctx.response;
    try {
      assertProfileMutationRequest(req);
    } catch (error) {
      if (error instanceof ProfileCoordinatorError) return jsonError(profileErrorStatus(error.code), error.code, "Profile runtime changed; retry the request");
      throw error;
    }

    const body = await readJson<SubmitBody>(req);
    if (!body) return jsonError(400, "bad_request", "Invalid JSON body");
    const { symbol, side, type, qty, price, stopPrice, reduceOnly, leverage, clientOrderId } = body;
    if (typeof symbol !== "string" || symbol.length === 0 || !VALID_SIDE.has(String(side)) || !VALID_TYPE.has(String(type))) {
      return jsonError(400, "bad_request", "symbol, side (BUY|SELL) and type (MARKET|LIMIT|STOP_MARKET) are required");
    }
    if (typeof clientOrderId !== "string" || clientOrderId.length < 8 || clientOrderId.length > 36) {
      return jsonError(400, "bad_request", "clientOrderId (8-36 chars) is required for every submission");
    }
    logCtx.symbol = symbol;
    logCtx.clientOrderId = clientOrderId;
    const qtyStr = typeof qty === "string" ? qty : typeof qty === "number" ? String(qty) : "";

    const rate = checkRateLimit(symbol, LIVE_MUTATION_OPERATIONS.SUBMIT_ORDER);
    if (!rate.allowed) {
      return rateLimitedResponse(rate.retryAfterSec, rate.limit, rate.remaining, rate.resetAt);
    }
    const start = performance.now();
    // Fast path: send straight through the kept-alive order channel. No user
    // stream, reconciliation or mutation-queue wait. The response carries the
    // updated state keyed by clientOrderId/orderId.
    if (cfg.fastExecution) {
      const manager = profileCoordinator().getActiveManager();
      if (!manager) return jsonError(409, "not_connected", "Connect to a Binance profile to trade");
      const outcome = await manager.fastPlaceOrder({
        symbol,
        side: String(side) === "BUY" ? "BUY" : "SELL",
        type: String(type) as "MARKET" | "LIMIT" | "STOP_MARKET",
        qty: qtyStr || undefined,
        price: typeof price === "string" ? price : undefined,
        stopPrice: typeof stopPrice === "string" ? stopPrice : undefined,
        reduceOnly: reduceOnly === true,
        clientOrderId,
      });
      const latencyMs = Math.round(performance.now() - start);
      observeLiveMutationLatency(symbol, LIVE_MUTATION_OPERATIONS.SUBMIT_ORDER, latencyMs);
      recordRequest(symbol, LIVE_MUTATION_OPERATIONS.SUBMIT_ORDER);
      publishFastState(manager);
      const payload = fastStatePayload(manager);
      audit("operator", outcome.ok ? "order.ui.accepted" : "order.ui.rejected", { symbol, clientOrderId, error: outcome.error }, ctx.ip);
      return jsonOk({ ...outcome, state: payload.state, trade: payload.trade }, { status: outcome.ok ? 200 : outcome.duplicate ? 409 : 422 });
    }
    let result;
    try {
      result = await runBrokerMutation(
        () => {
          assertProfileMutationRequest(req);
          return getBroker().submitOrder({
          symbol,
          side: String(side) === "BUY" ? "buy" : "sell",
          type: String(type) === "MARKET" ? "market" : String(type) === "LIMIT" ? "limit" : "stopMarket",
          qty: qtyStr || undefined,
          price: typeof price === "string" ? price : undefined,
          stopPrice: typeof stopPrice === "string" ? stopPrice : undefined,
          reduceOnly: reduceOnly === true,
          // Optional UI-selected leverage; the Binance adapter syncs it to the
          // exchange (POST /fapi/v1/leverage) before the order is placed.
          leverage: typeof leverage === "number" && Number.isFinite(leverage) && leverage >= 1 && leverage <= 125
            ? Math.floor(leverage)
            : undefined,
          clientOrderId,
        });
        },
        { symbol, clientOrderId },
      );
    } catch (error) {
      if (error instanceof ProfileCoordinatorError) return jsonError(profileErrorStatus(error.code), error.code, "Profile runtime changed; retry the request");
      throw error;
    }
    const latencyMs = Math.round(performance.now() - start);
    observeLiveMutationLatency(symbol, LIVE_MUTATION_OPERATIONS.SUBMIT_ORDER, latencyMs);
    recordRequest(symbol, LIVE_MUTATION_OPERATIONS.SUBMIT_ORDER);
    if (result instanceof Response) return result;

    audit("operator", result.ok ? "order.ui.accepted" : "order.ui.rejected", { symbol, clientOrderId, error: result.error }, ctx.ip);
    if (!result.ok) {
      return jsonOk({ ...result }, { status: result.duplicate ? 409 : 422 });
    }
    return jsonOk(result);
  });
}
