import { serverConfig } from "@/lib/server/env/config";
import { authenticate, isAuthFailure, jsonError, jsonOk } from "@/lib/server/http/guards";
import {
  isChartTemplateEnvelope,
  readChartTemplateStore,
  writeChartTemplateStore,
} from "@/lib/server/chart-templates-store";

export const dynamic = "force-dynamic";

/** GET /api/chart-templates — shared template document for every browser on this machine. */
export async function GET(req: Request): Promise<Response> {
  let cfg;
  try {
    cfg = serverConfig();
  } catch {
    return jsonError(503, "config", "Server configuration invalid");
  }
  const ctx = authenticate(req, cfg);
  if (isAuthFailure(ctx)) return ctx.response;
  const store = readChartTemplateStore();
  return jsonOk({ initialized: store.initialized, envelope: store.envelope });
}

/** PUT /api/chart-templates — replace the shared template document. */
export async function PUT(req: Request): Promise<Response> {
  let cfg;
  try {
    cfg = serverConfig();
  } catch {
    return jsonError(503, "config", "Server configuration invalid");
  }
  const ctx = authenticate(req, cfg);
  if (isAuthFailure(ctx)) return ctx.response;

  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return jsonError(400, "invalid_body", "Unreadable request body");
  }
  if (Buffer.byteLength(raw, "utf8") > 5_000_000) {
    return jsonError(413, "too_large", "Chart templates are too large");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return jsonError(400, "invalid_json", "Invalid JSON");
  }
  if (!isChartTemplateEnvelope(parsed)) {
    return jsonError(400, "invalid_templates", "Invalid chart template document");
  }
  try {
    if (!writeChartTemplateStore(parsed)) {
      return jsonError(413, "too_large", "Chart templates are too large");
    }
  } catch (error) {
    console.error("[maws] Could not write chart templates to local store.", error);
    return jsonError(500, "write_failed", "Could not save chart templates");
  }
  return jsonOk({ saved: true });
}
