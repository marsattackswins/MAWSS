/**
 * One REST book snapshot for the DOM ladder.
 *
 * The depth socket replaces the whole top-N book on every frame, so a REST
 * snapshot is only a fast first paint while the socket handshake finishes. It
 * goes through MAWS's own proxy (never Binance directly), and the first live
 * frame replaces it as soon as it arrives with a newer update id.
 */
import { toBinanceSymbol } from "@/lib/market/binance-intervals";
import { appSymbolForStreams } from "./agg-trade";
import { normalizeDepthSnapshot, type DepthBook } from "./depth";
import { DEFAULT_DEPTH_LEVELS } from "./depth-stream";

export type DepthSnapshotOptions = {
  /** Injection seam for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
};

/** Fetch the top levels for one contract; null when unavailable or invalid. */
export async function fetchDepthSnapshot(
  symbol: string,
  options: DepthSnapshotOptions = {},
): Promise<DepthBook | null> {
  const fetchImpl = options.fetchImpl ?? (typeof fetch === "undefined" ? null : fetch);
  if (!fetchImpl) return null;
  const contract = appSymbolForStreams(symbol);
  if (!contract) return null;
  const query = new URLSearchParams({
    symbol: toBinanceSymbol(contract),
    limit: String(DEFAULT_DEPTH_LEVELS),
  });
  try {
    const response = await fetchImpl(`/api/binance/depth?${query.toString()}`, {
      cache: "no-store",
    });
    if (!response.ok) return null;
    return normalizeDepthSnapshot(await response.json());
  } catch {
    return null;
  }
}
