import "server-only";

import { USDMClient } from "binance";

import type { EnvConfig } from "../../env/config";
import { log } from "../../log/logger";
import { CLOCK_PAST_BIAS_MS, clockState } from "../clock";
import { FAST_RECV_WINDOW_MS } from "./clock";
import { readWithRetry } from "./retry";
import { markFastConnect } from "./timing";

export type FastOrderChannelPhase = "idle" | "connecting" | "ready" | "failed";

export interface FastOrderChannelStatus {
  phase: FastOrderChannelPhase;
  ready: boolean;
  host: string;
  readyAt: number | null;
  latencyMs: number | null;
  error: string | null;
}

/**
 * Persistent order-entry channel for the fast path.
 *
 * Binance Demo Trading does not serve the USDⓈ-M WebSocket API on the demo
 * host (probed: wss://demo-fstream.binance.com/ws-fapi/v1 does not open; the
 * documented testnet host is retired), so the channel is REST over one
 * kept-alive HTTPS connection via the `binance` connector's USDMClient.
 * Opening it performs one public time probe on that connection; the same
 * connection and signer are reused for order entry in Stage 2.
 */
export class FastOrderChannel {
  readonly client: USDMClient;
  private state: FastOrderChannelStatus;
  private probed = false;

  constructor(private readonly cfg: EnvConfig) {
    const host = cfg.env === "testnet" ? "https://demo-fapi.binance.com" : "https://fapi.binance.com";
    this.client = new USDMClient({
      api_key: cfg.binanceApiKey ?? "",
      api_secret: cfg.binanceApiSecret ?? "",
      demoTrading: cfg.env === "testnet",
      testnet: false,
      disableTimeSync: true,
      keepAlive: true,
      recvWindow: Math.max(cfg.recvWindowMs, FAST_RECV_WINDOW_MS),
    }, { timeout: 10_000 });
    this.state = {
      phase: "idle",
      ready: false,
      host,
      readyAt: null,
      latencyMs: null,
      error: null,
    };
  }

  status(): FastOrderChannelStatus {
    return { ...this.state };
  }

  /**
   * Applies the process clock offset to the connector's request signer. The
   * same past bias as the REST client is applied: Binance rejects a timestamp
   * only ~1000 ms in the future, so a small overshoot must not be signed.
   */
  syncClockOffset(): void {
    const state = clockState();
    if (state) this.client.setTimeOffset(state.offsetMs - CLOCK_PAST_BIAS_MS);
  }

  async start(): Promise<FastOrderChannelStatus> {
    if (this.state.ready) return this.status();
    this.state = { ...this.state, phase: "connecting", error: null };
    const startedAt = Date.now();
    try {
      if (!this.probed) {
        await readWithRetry("order channel time", () => this.client.getServerTime(), {
          retries: 2,
          delayMs: 100,
        });
        this.probed = true;
      }
      this.syncClockOffset();
      const readyAt = Date.now();
      this.state = {
        ...this.state,
        phase: "ready",
        ready: true,
        readyAt,
        latencyMs: readyAt - startedAt,
        error: null,
      };
      markFastConnect("orderChannelReady", readyAt);
      log.info("fast order channel ready", { host: this.state.host, latencyMs: this.state.latencyMs, readyAt });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.state = {
        ...this.state,
        phase: "failed",
        ready: false,
        error,
      };
      markFastConnect("orderChannelFailed");
      log.error("fast order channel failed", { host: this.state.host, error });
    }
    return this.status();
  }
}
