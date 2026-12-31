import { localDevEnabled } from "@/lib/server/auth/local-dev";
import { serverConfig } from "@/lib/server/env/config";
import { authenticate, isAuthFailure, jsonError, jsonOk } from "@/lib/server/http/guards";
import { profileCoordinator } from "@/lib/server/profile/coordinator";

export const dynamic = "force-dynamic";

/** Local-dev test harness only: drop the user-data stream socket to test recovery UI. */
export async function POST(req: Request): Promise<Response> {
  if (!localDevEnabled()) return jsonError(404, "not_found", "Not found");
  let cfg;
  try {
    cfg = serverConfig();
  } catch {
    return jsonError(503, "config", "Server configuration invalid");
  }
  const auth = authenticate(req, cfg);
  if (isAuthFailure(auth)) return auth.response;
  const manager = profileCoordinator().getActiveManager();
  if (!manager) return jsonError(409, "not_connected", "No attached profile");
  const dropped = manager.dropStreamForTest();
  return jsonOk({ dropped });
}
