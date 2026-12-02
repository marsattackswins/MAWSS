import { audit } from "@/lib/server/audit/log";
import { clientIp, rateLimitLogin, type GuardRequest } from "@/lib/server/auth/guard";
import { hashPassword } from "@/lib/server/auth/password";
import { createSession } from "@/lib/server/auth/session";
import {
  isLoopbackRequest,
  isOperatorConfigured,
  persistOperatorAuth,
} from "@/lib/server/auth/operator-setup";
import { serverConfig } from "@/lib/server/env/config";
import { jsonError, jsonOk, sessionCookieAttributes } from "@/lib/server/http/guards";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const host = req.headers.get("host");
  const origin = req.headers.get("origin");
  const canSetup = isLoopbackRequest(host, origin);
  const configured = isOperatorConfigured();

  return jsonOk({ configured, canSetup });
}

export async function POST(req: Request): Promise<Response> {
  const host = req.headers.get("host");
  const origin = req.headers.get("origin");

  if (!isLoopbackRequest(host, origin)) {
    return jsonError(403, "forbidden", "Password setup is only permitted from localhost");
  }

  const guardReq: GuardRequest = {
    method: req.method,
    url: req.url,
    headers: { get: (name: string) => req.headers.get(name) },
  };

  let cfg;
  try {
    cfg = serverConfig();
  } catch {
    // If config hasn't loaded yet because MAWS_OPERATOR_AUTH is missing, that's fine.
    cfg = null;
  }

  const ip = cfg ? clientIp(guardReq, cfg) : "127.0.0.1";
  if (!rateLimitLogin(ip)) {
    return jsonError(429, "rate_limited", "Too many attempts; try again later");
  }

  let body: { password?: unknown } | null = null;
  try {
    body = (await req.json()) as { password?: unknown };
  } catch {
    return jsonError(400, "bad_request", "Invalid JSON body");
  }

  const password = typeof body?.password === "string" ? body.password : "";
  if (!password || password.length < 4) {
    return jsonError(400, "invalid_password", "Password must be at least 4 characters long");
  }
  if (password.length > 512) {
    return jsonError(400, "invalid_password", "Password cannot exceed 512 characters");
  }

  try {
    const verifier = hashPassword(password);
    persistOperatorAuth(verifier);
  } catch {
    return jsonError(500, "persistence_failed", "Failed to persist operator password");
  }

  const newCfg = serverConfig();
  const ua = req.headers.get("user-agent");
  const { sessionId, csrfToken } = createSession(ua);

  audit("operator", "setup.password_configured", { loopback: true }, ip);

  return jsonOk(
    { success: true, csrf: csrfToken },
    { headers: { "set-cookie": sessionCookieAttributes(newCfg, sessionId) } },
  );
}
