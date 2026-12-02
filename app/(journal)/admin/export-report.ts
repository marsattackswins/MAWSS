import { exportPdf, type ReviewDocument } from "@journal/lib/export-review";
import type {
  BrokerHealth,
  FeedProbe,
  HealthSnapshot,
  LatencySample,
  MetricsSnapshot,
  PerformanceMetrics,
  TradingHealthSnapshot,
} from "./types";
import type { RiskCockpitSnapshot } from "./RiskCockpit";

export interface OperationsReportInput {
  generatedAt: number;
  health: HealthSnapshot | null;
  tradingHealth: TradingHealthSnapshot | null;
  risk: RiskCockpitSnapshot | null;
  performance: PerformanceMetrics | null;
  metrics: MetricsSnapshot | null;
  broker: BrokerHealth | null;
  feedProbes: { candlesticks: FeedProbe; quotes: FeedProbe } | null;
  latencyHistory: LatencySample[];
}

/**
 * The current console snapshot as plain review-style text: `##` lines become
 * headings in the shared PDF builder, so no new rendering path is needed.
 */
export function buildOperationsReport(input: OperationsReportInput): ReviewDocument {
  const { health, tradingHealth, risk, performance, metrics, broker, feedProbes } = input;
  const lines: string[] = [];
  const row = (label: string, value: string | number | null | undefined) =>
    lines.push(`${label}: ${value == null || value === "" ? "N/A" : value}`);

  lines.push("## Snapshot");
  row("Generated", new Date(input.generatedAt).toLocaleString());
  row("Environment", health?.managerStatus === "idle" ? "Disconnected" : (health?.env ?? null));
  row("Version", health?.version ? `v${health.version}` : null);
  row("Uptime", seconds(health?.uptimeSeconds ?? null));

  lines.push("");
  lines.push("## System");
  row("Application API", health ? (health.healthy ? "Healthy" : "Unhealthy") : null);
  row("Manager", health?.managerStatus ?? null);
  row("Manager error", health?.managerError ?? "None");
  row("Position mode", health?.positionMode.error ?? health?.positionMode.mode ?? null);
  row(
    "Circuit breakers",
    tradingHealth ? (tradingHealth.circuits.healthy ? "Closed" : `${tradingHealth.circuits.openCircuits.length} open`) : null,
  );
  row("Open circuits", tradingHealth?.circuits.openCircuits.join(", ") || "None");

  lines.push("");
  lines.push("## Order submissions");
  row("Can submit", health ? (health.execution.canSubmit ? "Yes" : "No") : null);
  row("Profile execution", health ? (health.execution.profileExecutionEnabled ? "Enabled" : "Disabled") : null);
  row("Runtime switch", health ? (health.execution.runtimeEnabled ? "Enabled" : "Disabled") : null);
  row("Frozen", health ? (health.submissionsFrozen ? "Yes" : "No") : null);
  for (const reason of [...(health?.execution.reasons ?? []), ...(health?.frozenReasons ?? [])]) {
    lines.push(`- ${reason}`);
  }

  lines.push("");
  lines.push("## Trading");
  const stream = tradingHealth?.feed.serverTradingStream;
  row("Private stream", stream ? `${stream.status} (${stream.phase ?? "no phase"})` : null);
  row("Last stream message", stream?.lastMessageAt ? new Date(stream.lastMessageAt).toLocaleString() : null);
  row("Stream reconnects", stream?.reconnects ?? null);
  const recon = tradingHealth?.execution.reconciliation;
  row("Reconciliation", recon ? `${recon.mismatches} mismatches across ${recon.runs} runs` : null);
  for (const breaker of tradingHealth?.circuits.breakers ?? []) {
    lines.push(`- ${breaker.name}: ${breaker.state}, ${breaker.totalRejections} rejections`);
  }

  lines.push("");
  lines.push("## Risk and exposure");
  if (!risk) {
    lines.push("Risk snapshot unavailable.");
  } else if (!risk.sourceAvailable) {
    lines.push(risk.sourceMessage ?? "No server-side risk state.");
  } else {
    row("Gross exposure", money(risk.exposure.grossNotionalUsd));
    row("Equity", moneyOrNull(risk.account.equityUsd));
    row("Used margin", moneyOrNull(risk.account.usedMarginUsd));
    row("Free margin", moneyOrNull(risk.account.freeMarginUsd));
    row("Effective leverage", risk.exposure.effectiveLeverage == null ? null : `${risk.exposure.effectiveLeverage}x`);
    row("Realized P&L today", money(risk.pnl.realizedTodayUsd));
    row("Unrealized P&L", money(risk.pnl.unrealizedUsd));
    row("Daily loss limit", risk.pnl.dailyLossLimitUsd == null ? null : money(risk.pnl.dailyLossLimitUsd));
    for (const position of risk.positions) {
      lines.push(
        `- ${position.symbol} ${position.side} ${position.size}: notional ${money(position.notional)}, ` +
          `unrealized ${money(position.unrealizedPnl)}, liquidation ${position.liquidationPrice == null ? "N/A" : position.liquidationPrice}`,
      );
    }
  }

  lines.push("");
  lines.push("## Performance");
  if (!performance) {
    lines.push("Performance metrics unavailable.");
  } else {
    row("Orders", `${performance.orders.submitted} submitted, ${performance.orders.filled} filled, ${performance.orders.rejected} rejected`);
    row("Fill rate", `${performance.orders.fill_rate_pct}%`);
    row("API", `${performance.api.requests} requests, ${performance.api.errors} errors (${performance.api.error_rate_pct}%)`);
    row("API latency", `avg ${performance.api.latency_ms?.avg ?? "N/A"}, p95 ${performance.api.latency_ms?.p95 ?? "N/A"}`);
    row("Private stream", `${performance.websocket.messages} messages, ${performance.websocket.reconnects} reconnects, ${performance.websocket.errors} errors`);
    row("Reconciliation", `${performance.reconciliation.runs} runs, ${performance.reconciliation.drift_detected} drifts`);
    row("Risk events", `${performance.risk.freeze_events} freezes, ${performance.risk.limit_breaches} limit breaches`);
  }

  lines.push("");
  lines.push("## Binance API and feeds");
  row("Broker", broker ? `${broker.status} (${broker.latency_ms}ms)` : null);
  row("Candlestick probe", probe(feedProbes?.candlesticks ?? null));
  row("Quote probe", probe(feedProbes?.quotes ?? null));
  const latency = input.latencyHistory.map((sample) => sample.latencyMs);
  row("Latency samples", latency.length === 0
    ? null
    : `${latency.length} checks, min ${Math.min(...latency)}ms, max ${Math.max(...latency)}ms`);

  lines.push("");
  lines.push("## Recent events");
  const events = (metrics?.recent_events ?? []).slice(-10).reverse();
  if (events.length === 0) {
    lines.push("No recent server events.");
  } else {
    for (const event of events) {
      lines.push(`- ${new Date(event.ts).toLocaleTimeString()} | ${event.type} | ${event.label}`);
    }
  }

  return {
    title: "MAWS operations snapshot",
    subtitle: `${health?.env ?? "unknown environment"} | ${new Date(input.generatedAt).toLocaleString()}`,
    lines,
  };
}

export async function exportOperationsReport(input: OperationsReportInput): Promise<void> {
  const [file] = await exportPdf(buildOperationsReport(input));
  if (!file) throw new Error("The report export produced no file.");
  const url = URL.createObjectURL(file.blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function seconds(value: number | null): string | null {
  if (value == null) return null;
  const days = Math.floor(value / 86400);
  const hours = Math.floor((value % 86400) / 3600);
  const mins = Math.floor((value % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function money(value: number): string {
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function moneyOrNull(value: number | null): string | null {
  return value == null ? null : money(value);
}

function probe(value: FeedProbe | null): string | null {
  if (!value) return null;
  return `${value.level}${value.latencyMs == null ? "" : ` (${value.latencyMs}ms)`}`;
}
