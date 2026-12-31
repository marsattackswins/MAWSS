import { serverConfig } from "@/lib/server/env/config";
import { authenticate, isAuthFailure, jsonError, jsonOk } from "@/lib/server/http/guards";
import { assertProfileMutationRequest, ProfileCoordinatorError, profileCoordinator, profileErrorStatus } from "@/lib/server/profile/coordinator";
import { fastStatePayload, publishFastState } from "@/lib/server/binance/fast/state-push";

export const dynamic = "force-dynamic";

/**
 * Fast-path safety re-fetch: when the user-data stream is down while a
 * position is open, the browser asks the server to re-read positions/orders
 * from REST immediately instead of waiting for the next reconciliation.
 */
export async function POST(req: Request): Promise<Response> {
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
  const manager = profileCoordinator().getActiveManager();
  if (!manager) return jsonError(409, "not_connected", "Connect to a Binance profile first");
  try {
    await manager.snapshot();
    publishFastState(manager);
    return jsonOk(fastStatePayload(manager));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Position refresh failed";
    return jsonError(502, "resync_failed", message);
  }
}
