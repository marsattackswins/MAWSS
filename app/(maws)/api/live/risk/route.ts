import { audit } from "@/lib/server/audit/log";
import { serverConfig } from "@/lib/server/env/config";
import { authenticate, isAuthFailure, jsonError, jsonOk, readJson } from "@/lib/server/http/guards";
import { assertProfileMutationRequest, ProfileCoordinatorError, profileCoordinator, profileErrorStatus } from "@/lib/server/profile/coordinator";
import { publishFastState } from "@/lib/server/binance/fast/state-push";

export const dynamic = "force-dynamic";

/** Active risk caps and fast-execution state for the attached profile. */
export async function GET(req: Request): Promise<Response> {
  let cfg;
  try {
    cfg = serverConfig();
  } catch {
    return jsonError(503, "config", "Server configuration invalid");
  }
  const auth = authenticate(req, cfg);
  if (isAuthFailure(auth)) return auth.response;
  const manager = profileCoordinator().getActiveManager();
  const limits = manager ? manager.riskLimits() : cfg.risk;
  return jsonOk({
    limits,
    fastExecution: manager ? manager.cfg.fastExecution : cfg.fastExecution,
    envDefaultFastExecution: cfg.fastExecution,
    connected: Boolean(manager),
  });
}

/** Updates risk caps and/or the per-profile fastExecution toggle. */
export async function PATCH(req: Request): Promise<Response> {
  let cfg;
  try {
    cfg = serverConfig();
  } catch {
    return jsonError(503, "config", "Server configuration invalid");
  }
  const auth = authenticate(req, cfg);
  if (isAuthFailure(auth)) return auth.response;
  try {
    assertProfileMutationRequest(req);
  } catch (error) {
    if (error instanceof ProfileCoordinatorError) return jsonError(profileErrorStatus(error.code), error.code, "Profile runtime changed; retry the request");
    throw error;
  }
  const body = await readJson<Record<string, unknown>>(req);
  if (!body || typeof body !== "object") return jsonError(400, "bad_request", "JSON body required");
  const manager = profileCoordinator().getActiveManager();
  if (!manager) return jsonError(409, "not_connected", "Connect to a Binance profile to change risk caps");

  const num = (key: string): number | undefined => {
    const raw = body[key];
    if (raw === undefined || raw === null || raw === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : NaN;
  };
  const patch: { maxOrderNotionalUsd?: number; maxGrossExposureUsd?: number; maxOpenPositions?: number; dailyLossPct?: number } = {};
  for (const key of ["maxOrderNotionalUsd", "maxGrossExposureUsd", "maxOpenPositions", "dailyLossPct"] as const) {
    const v = num(key);
    if (v === undefined) continue;
    if (Number.isNaN(v)) return jsonError(400, "bad_request", `${key} must be a positive number`);
    patch[key] = key === "maxOpenPositions" ? Math.floor(v) : v;
  }
  try {
    if (Object.keys(patch).length > 0) {
      manager.updateRiskLimits(patch);
      audit("operator", "risk.limits.updated", { ...patch }, auth.ip);
    }
    if (typeof body.fastExecution === "boolean") {
      const res = await manager.setFastExecution(body.fastExecution);
      if (!res.ok) return jsonError(409, "fast_execution_locked", res.error ?? "Cannot switch execution mode now");
      audit("operator", "execution.fast.updated", { fastExecution: res.fastExecution }, auth.ip);
      publishFastState(manager);
    }
  } catch (error) {
    return jsonError(400, "bad_request", error instanceof Error ? error.message : "Invalid risk limits");
  }
  return jsonOk({
    limits: manager.riskLimits(),
    fastExecution: manager.cfg.fastExecution,
    connected: true,
  });
}
