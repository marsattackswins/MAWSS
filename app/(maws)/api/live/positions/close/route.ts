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

/** Explicit reduce-only market close; allowed while normal submissions are halted. */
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

    const body = await readJson<{ symbol?: unknown }>(req);
    if (!body || typeof body.symbol !== "string") {
      return jsonError(400, "bad_request", "symbol is required");
    }
    const { symbol } = body;
    logCtx.symbol = symbol;

    const rate = checkRateLimit(symbol, LIVE_MUTATION_OPERATIONS.CLOSE_POSITION);
    if (!rate.allowed) {
      return rateLimitedResponse(rate.retryAfterSec, rate.limit, rate.remaining, rate.resetAt);
    }
    const start = performance.now();
    if (cfg.fastExecution) {
      const manager = profileCoordinator().getActiveManager();
      if (!manager) return jsonError(409, "not_connected", "Connect to a Binance profile to trade");
      const outcome = await manager.fastClosePosition(symbol);
      observeLiveMutationLatency(symbol, LIVE_MUTATION_OPERATIONS.CLOSE_POSITION, Math.round(performance.now() - start));
      recordRequest(symbol, LIVE_MUTATION_OPERATIONS.CLOSE_POSITION);
      publishFastState(manager);
      const payload = fastStatePayload(manager);
      audit("operator", outcome.ok ? "position.ui.closed" : "position.ui.close_rejected", { symbol, error: outcome.error }, ctx.ip);
      return jsonOk({ ...outcome, state: payload.state, trade: payload.trade }, { status: outcome.ok ? 200 : 422 });
    }
    let result;
    try {
      result = await runBrokerMutation(
        () => {
          assertProfileMutationRequest(req);
          return getBroker().emergencyClosePosition(symbol);
        },
        { symbol },
      );
    } catch (error) {
      if (error instanceof ProfileCoordinatorError) return jsonError(profileErrorStatus(error.code), error.code, "Profile runtime changed; retry the request");
      throw error;
    }
    observeLiveMutationLatency(symbol, LIVE_MUTATION_OPERATIONS.CLOSE_POSITION, Math.round(performance.now() - start));
    recordRequest(symbol, LIVE_MUTATION_OPERATIONS.CLOSE_POSITION);
    if (result instanceof Response) return result;
    const response = result.status === "NO_POSITION"
      ? { ...result, ok: false, error: `No open position for ${symbol}` }
      : result;

    audit("operator", response.ok ? "position.ui.closed" : "position.ui.close_rejected", {
      symbol: body.symbol,
      error: response.error,
    }, ctx.ip);
    return jsonOk(response, { status: response.ok ? 200 : 422 });
  });
}
