import { useLiveStore } from "./store";

import type {
  LiveHistoryDto,
  LiveProfileId,
  LiveStateDto,
  MetaDto,
  OrderActionResult,
  ProfileMetadataDto,
  ProfileRuntimeStatusDto,
  SessionInfo,
  TradeStateDto,
} from "./types";
import type { FreezeClearResultDto, FreezeListDto } from "./types";

let csrfToken: string | null = null;

export function setCsrf(token: string | null): void {
  csrfToken = token;
}

export class LiveAuthError extends Error {
  constructor() {
    super("Live session expired");
    this.name = "LiveAuthError";
  }
}

export class LiveApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "LiveApiError";
  }
}

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.method && init.method !== "GET") {
    if (csrfToken) headers["x-maws-csrf"] = csrfToken;
    if (path.startsWith("/api/live/")) {
      const live = useLiveStore.getState();
      if (live.profileId !== null) {
        headers["x-maws-profile-id"] = live.profileId;
        headers["x-maws-profile-generation"] = String(live.generation);
      } else if (path !== "/api/live/profile/switch") {
        throw new LiveApiError("not_connected", "Connect Testnet or Live first.", 409);
      }
    }
  }
  const res = await fetch(path, {
    method: init.method ?? "GET",
    headers,
    credentials: "same-origin",
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 401) throw new LiveAuthError();
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: { code?: string; message?: string } })
    | null;
  if (!res.ok) {
    const errorBody = data && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
    const errorObject = errorBody && typeof errorBody === "object" ? errorBody as { code?: unknown; message?: unknown } : null;
    const code = typeof errorObject?.code === "string" ? errorObject.code : "http_error";
    const message = typeof errorBody === "string"
      ? errorBody
      : typeof errorObject?.message === "string"
        ? errorObject.message
        : `Request failed (${res.status})`;
    throw new LiveApiError(code, message, res.status);
  }
  return data as T;
}

export const liveApi = {
  session(): Promise<SessionInfo> {
    return call("/api/auth/session");
  },
  login(password: string): Promise<{ csrf: string }> {
    return call("/api/auth/login", { method: "POST", body: { password } });
  },
  logout(): Promise<{ ok: boolean }> {
    return call("/api/auth/logout", { method: "POST", body: {} });
  },
  disconnect(): Promise<{ ok: boolean }> {
    return call("/api/live/disconnect", { method: "POST", body: {} });
  },
  meta(): Promise<MetaDto> {
    return call("/api/live/meta");
  },
  profiles(): Promise<{ profiles: ProfileMetadataDto[] }> {
    return call("/api/live/profiles");
  },
  profile(): Promise<ProfileRuntimeStatusDto> {
    return call("/api/live/profile");
  },
  switchProfile(input: { profileId: LiveProfileId; confirmProduction: boolean; requestId: string }): Promise<ProfileRuntimeStatusDto> {
    return call("/api/live/profile/switch", { method: "POST", body: input });
  },
  state(): Promise<LiveStateDto> {
    return call("/api/live/state");
  },
  history(limit = 200): Promise<LiveHistoryDto> {
    return call(`/api/live/history?limit=${limit}`);
  },
  submitOrder(input: {
    symbol: string;
    side: "BUY" | "SELL";
    type: "MARKET" | "LIMIT" | "STOP_MARKET";
    qty: string;
    price?: string;
    stopPrice?: string;
    /** UI-selected leverage; the server syncs it to Binance before the order. */
    leverage?: number;
    clientOrderId: string;
  }): Promise<OrderActionResult> {
    return call("/api/live/orders", { method: "POST", body: input });
  },
  cancelOrder(clientOrderId: string, symbol: string): Promise<OrderActionResult> {
    return call("/api/live/orders/cancel", { method: "POST", body: { clientOrderId, symbol } });
  },
  closePosition(symbol: string): Promise<OrderActionResult> {
    return call("/api/live/positions/close", { method: "POST", body: { symbol } });
  },
  reversePosition(input: {
    symbol: string;
    newQty: string;
    expectedPositionQty: string;
    expectedPositionSide: "long" | "short";
    clientOrderId: string;
  }): Promise<OrderActionResult & { resultingPosition?: { side: "long" | "short"; qty: string } | null }> {
    return call("/api/live/positions/reverse", { method: "POST", body: input });
  },
  protect(input: { symbol: string; tpPrice?: string; slPrice?: string }): Promise<{
    ok?: boolean;
    tp?: OrderActionResult;
    sl?: OrderActionResult;
    error?: string;
    state?: LiveStateDto;
    trade?: TradeStateDto;
  }> {
    return call("/api/live/protect", { method: "POST", body: input });
  },
  removeProtection(symbol: string): Promise<{
    ok: boolean;
    error?: string;
    state?: LiveStateDto;
    trade?: TradeStateDto;
  }> {
    return call("/api/live/protect/remove", { method: "POST", body: { symbol } });
  },
  setGates(input: { executionEnabled?: boolean; killSwitch?: boolean }): Promise<{ decision: unknown }> {
    return call("/api/live/gates", { method: "POST", body: input });
  },
  freezes(): Promise<FreezeListDto> {
    return call("/api/live/freezes");
  },
  /** Operator unfreeze. Confirmation is explicit, never implied by a click. */
  clearFreeze(code?: string): Promise<FreezeClearResultDto> {
    return call("/api/live/freezes", { method: "POST", body: code ? { code, confirm: true } : { confirm: true } });
  },
  reconcile(): Promise<{ result: string; diffs: string[] }> {
    return call("/api/live/reconcile", { method: "POST", body: {} });
  },
  resyncFast(): Promise<{ state: LiveStateDto; trade?: TradeStateDto }> {
    return call("/api/live/fast/resync", { method: "POST", body: {} });
  },
  flattenAll(): Promise<{ canceledOrderIds: string[]; closedPositions: Array<{ symbol: string }>; failures: unknown[] }> {
    return call("/api/live/emergency/flatten", { method: "POST", body: {} });
  },
  risk(): Promise<{ limits: import("./store").RiskCapsDto; fastExecution: boolean; envDefaultFastExecution?: boolean; connected?: boolean }> {
    return call("/api/live/risk");
  },
  updateRisk(patch: Record<string, number | boolean>): Promise<{ limits: import("./store").RiskCapsDto; fastExecution: boolean }> {
    return call("/api/live/risk", { method: "PATCH", body: patch });
  },
};
