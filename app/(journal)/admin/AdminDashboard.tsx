"use client";

import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, Download, Menu, RefreshCw, Undo2, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@journal/components/ui/badge";
import { Button } from "@journal/components/ui/button";
import { Card, CardContent } from "@journal/components/ui/card";
import { Skeleton } from "@journal/components/ui/skeleton";
import RiskCockpit, { type RiskCockpitSnapshot } from "./RiskCockpit";
import OperationsConsole, { type PanelErrors } from "./OperationsConsole";
import AppPowerControl from "./AppPowerControl";
import { exportOperationsReport } from "./export-report";
import { AdminShell, ADMIN_VIEW_LABELS, useAdminNavDrawer, type AdminView } from "./AdminShell";
import { formatEnvironment, formatTime } from "./console-ui";
import type {
  BrokerHealth,
  FeedProbe,
  HealthSnapshot,
  LatencySample,
  MetricsSnapshot,
  PerformanceMetrics,
  TerminalLogsSnapshot,
  TradingHealthSnapshot,
} from "./types";

const EMPTY_ERRORS: PanelErrors = {
  health: null,
  trading: null,
  risk: null,
  performance: null,
  metrics: null,
  broker: null,
  logs: null,
};

const LATENCY_HISTORY_KEY = "maws.status.latency-history";

/**
 * Last successful console snapshot for this page load. The console is a real
 * route, so leaving and returning remounts it with no data; seeding from the
 * snapshot paints the last known state at once, then the live refresh replaces
 * it. Deliberately in memory only, like the journal's snapshots: risk and
 * performance figures are never written to browser storage.
 */

type AdminSnapshot = {
  savedAt: number;
  health: HealthSnapshot | null;
  tradingHealth: TradingHealthSnapshot | null;
  risk: RiskCockpitSnapshot | null;
  performance: PerformanceMetrics | null;
  metrics: MetricsSnapshot | null;
  broker: BrokerHealth | null;
};

let adminSnapshot: AdminSnapshot | null = null;

function readAdminSnapshot(): AdminSnapshot | null {
  return adminSnapshot;
}

/** Merge in what this refresh actually received; a failed panel keeps its last good value. */
function writeAdminSnapshot(next: Partial<Omit<AdminSnapshot, "savedAt">>): void {
  const previous = adminSnapshot;
  adminSnapshot = {
    savedAt: Date.now(),
    health: next.health ?? previous?.health ?? null,
    tradingHealth: next.tradingHealth ?? previous?.tradingHealth ?? null,
    risk: next.risk ?? previous?.risk ?? null,
    performance: next.performance ?? previous?.performance ?? null,
    metrics: next.metrics ?? previous?.metrics ?? null,
    broker: next.broker ?? previous?.broker ?? null,
  };
}

/** The journal's "Back to chart": the same outline/sm button, Undo2 icon and
 *  embedded-window handshake its filter bar uses. */
function BackToChart() {
  const router = useRouter();

  const handleBack = useCallback(() => {
    if (typeof window !== "undefined" && window.parent !== window) {
      window.parent.postMessage({ source: "maws-journal", type: "close" }, "*");
      window.parent.postMessage({ source: "maws-admin", type: "close" }, "*");
    } else {
      router.push("/");
    }
  }, [router]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const target = e.target as HTMLElement | null;
        if (!target?.closest("input, textarea, select, [contenteditable='true']")) {
          e.preventDefault();
          handleBack();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleBack]);

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      title="Back to the trading view (Esc also closes)"
      onClick={handleBack}
    >
      <Undo2 className="h-3.5 w-3.5" />
      Back to chart
    </Button>
  );
}

/**
 * The console sits inside the journal's own design system: same stylesheet,
 * tokens, sidebar classes, buttons, cards, badges, tabs, tooltips and motion.
 */
export default function AdminDashboard() {
  const [view, setView] = useState<AdminView>("overview");
  const selectView = useCallback((next: AdminView) => setView(next), []);

  return (
    <AdminShell view={view} onSelect={selectView}>
      <ConsoleBody view={view} onSelect={selectView} />
    </AdminShell>
  );
}

function ConsoleBody({
  view,
  onSelect,
}: {
  view: AdminView;
  onSelect: (view: AdminView) => void;
}) {
  const openNav = useAdminNavDrawer();
  const [health, setHealth] = useState<HealthSnapshot | null>(null);
  const [tradingHealth, setTradingHealth] = useState<TradingHealthSnapshot | null>(null);
  const [risk, setRisk] = useState<RiskCockpitSnapshot | null>(null);
  const [performance, setPerformance] = useState<PerformanceMetrics | null>(null);
  const [metrics, setMetrics] = useState<MetricsSnapshot | null>(null);
  const [terminalLogs, setTerminalLogs] = useState<TerminalLogsSnapshot | null>(null);
  const [broker, setBroker] = useState<BrokerHealth | null>(null);
  const [feedProbes, setFeedProbes] = useState<{ candlesticks: FeedProbe; quotes: FeedProbe } | null>(null);
  const [latencyHistory, setLatencyHistory] = useState<LatencySample[]>([]);
  const [errors, setErrors] = useState<PanelErrors>(EMPTY_ERRORS);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  // A view switch starts at the top, exactly like a journal tab.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [view]);

  const refresh = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setRefreshing(true);

    const results = await Promise.allSettled([
      fetchJson<HealthSnapshot>("/api/health", controller.signal),
      fetchJson<TradingHealthSnapshot>("/api/status/trading-health", controller.signal),
      fetchJson<RiskCockpitSnapshot>("/api/admin/risk", controller.signal),
      fetchJson<PerformanceMetrics>("/api/admin/performance", controller.signal),
      fetchJson<MetricsSnapshot>("/api/admin/metrics", controller.signal),
      fetchJson<BrokerHealth>("/api/health/broker", controller.signal),
      fetchJson<TerminalLogsSnapshot>("/api/admin/logs?limit=300", controller.signal),
    ]);

    if (controller.signal.aborted) return;

    const [healthResult, tradingResult, riskResult, performanceResult, metricsResult, brokerResult, logsResult] = results;
    if (healthResult.status === "fulfilled") setHealth(healthResult.value);
    if (tradingResult.status === "fulfilled") setTradingHealth(tradingResult.value);
    if (riskResult.status === "fulfilled") setRisk(riskResult.value);
    if (performanceResult.status === "fulfilled") setPerformance(performanceResult.value);
    if (metricsResult.status === "fulfilled") setMetrics(metricsResult.value);
    if (logsResult.status === "fulfilled") setTerminalLogs(logsResult.value);

    let brokerData: BrokerHealth | null = brokerResult.status === "fulfilled" ? brokerResult.value : null;
    // The broker endpoint answers 503 while degraded — still a valid observation.
    if (brokerResult.status === "rejected" && isHttpError(brokerResult.reason, 503)) {
      try {
        brokerData = await fetchJson<BrokerHealth>("/api/health/broker", controller.signal);
      } catch {
        brokerData = null;
      }
    }
    setBroker(brokerData);
    if (brokerData) {
      setLatencyHistory((prev) =>
        persistLatencyHistory([...prev, { latencyMs: brokerData!.latency_ms, checkedAt: Date.now() }].slice(-120)),
      );
    }
    setFeedProbes({
      candlesticks: await probeFeed("/api/binance/klines?symbol=BTCUSDT&interval=1m&limit=1", controller.signal),
      quotes: await probeFeed("/api/binance/ticker?symbol=BTCUSDT", controller.signal),
    });

    setErrors({
      health: resultError(healthResult, "Application health is unavailable"),
      trading: resultError(tradingResult, "Server trading health is unavailable"),
      risk: resultError(riskResult, "Risk snapshot is unavailable"),
      performance: resultError(performanceResult, "Performance metrics are unavailable"),
      metrics: resultError(metricsResult, "Recent events are unavailable"),
      broker: brokerData ? null : resultError(brokerResult, "Binance API is unreachable"),
      logs: resultError(logsResult, "Terminal logs are unavailable"),
    });
    writeAdminSnapshot({
      health: healthResult.status === "fulfilled" ? healthResult.value : null,
      tradingHealth: tradingResult.status === "fulfilled" ? tradingResult.value : null,
      risk: riskResult.status === "fulfilled" ? riskResult.value : null,
      performance: performanceResult.status === "fulfilled" ? performanceResult.value : null,
      metrics: metricsResult.status === "fulfilled" ? metricsResult.value : null,
      broker: brokerData,
    });
    setLastRefresh(Date.now());
    setLoading(false);
    setRefreshing(false);
  }, []);

  const exportReport = useCallback(async () => {
    setExporting(true);
    setExportError(null);
    try {
      await exportOperationsReport({
        generatedAt: Date.now(),
        health,
        tradingHealth,
        risk,
        performance,
        metrics,
        broker,
        feedProbes,
        latencyHistory,
      });
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "Report export failed.");
    } finally {
      setExporting(false);
    }
  }, [health, tradingHealth, risk, performance, metrics, broker, feedProbes, latencyHistory]);

  useEffect(() => {
    setLatencyHistory(readLatencyHistory());
    const cached = readAdminSnapshot();
    if (cached) {
      setHealth(cached.health);
      setTradingHealth(cached.tradingHealth);
      setRisk(cached.risk);
      setPerformance(cached.performance);
      setMetrics(cached.metrics);
      setBroker(cached.broker);
      setLastRefresh(cached.savedAt);
      setLoading(false);
    }
    void refresh();
    const interval = window.setInterval(() => {
      void refresh();
    }, 10000);
    return () => {
      window.clearInterval(interval);
      requestRef.current?.abort();
    };
  }, [refresh]);

  const hasData = health || tradingHealth || risk || performance || metrics;

  return (
    <>
      {/* The journal's filter bar: title and Back to chart on the left, quiet
       *  actions on the right, pinned above the scrolling content. */}
      <div className="sticky top-0 z-10 flex min-h-14 min-w-0 flex-wrap items-center gap-2 border-b bg-background/95 px-4 py-2 backdrop-blur">
        <div className="journal-title-group mr-auto flex min-w-0 items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="lg:hidden"
            onClick={openNav}
            aria-label="Open navigation"
            title="Open navigation"
          >
            <Menu />
          </Button>
          <h1 className="min-w-0 text-base font-semibold tracking-tight">
            {ADMIN_VIEW_LABELS[view]}
          </h1>
          {view !== "overview" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onSelect("overview")}
              title="Back to the overview"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Overview
            </Button>
          )}
          <BackToChart />
        </div>
        <div className="journal-header-actions flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {/* The environment is only a mode while a profile is attached; with
           *  nothing attached the operator is Disconnected, not on Testnet. */}
          <EnvironmentChip
            env={health?.managerStatus === "idle" ? null : (health?.env ?? null)}
          />
          <AppPowerControl />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void exportReport()}
            disabled={exporting || !hasData}
            title="Download a PDF of this snapshot"
          >
            <Download className={exporting ? "animate-pulse" : ""} />
            Report
          </Button>
          <Button type="button" size="sm" onClick={() => void refresh()} disabled={refreshing}>
            <RefreshCw className={refreshing ? "animate-spin" : ""} />
            Refresh
          </Button>
        </div>
      </div>

      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{lastRefresh ? `Last refreshed ${formatTime(lastRefresh)}` : "Collecting operational data…"}</span>
          <span>{refreshing ? "Refreshing…" : "Auto-refreshes every 10 seconds"}</span>
          {exportError && (
            <span className="text-warn" role="alert">
              Report export failed: {exportError}
            </span>
          )}
        </div>

        {hasData ? (
          <>
            <RefreshNotice errors={errors} />
            <OperationsConsole
              health={health}
              tradingHealth={tradingHealth}
              risk={risk}
              performance={performance}
              metrics={metrics}
              broker={broker}
              terminalLogs={terminalLogs}
              feedProbes={feedProbes}
              latencyHistory={latencyHistory}
              errors={errors}
              loading={loading}
              RiskPanel={RiskCockpit}
              view={view}
              onViewChange={onSelect}
            />
          </>
        ) : loading ? (
          <LoadingState />
        ) : (
          <FailureState onRetry={() => void refresh()} />
        )}
      </div>
    </>
  );
}

function RefreshNotice({ errors }: { errors: PanelErrors }) {
  const failed = Object.entries(errors).filter(([, message]) => message);
  if (failed.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-card px-3 py-2 text-xs text-warn">
      <AlertTriangle className="h-3.5 w-3.5" />
      <span>
        Some panels are showing their last successful snapshot or are unavailable: {formatFailedPanels(failed)}.
      </span>
    </div>
  );
}

function formatFailedPanels(failed: Array<[string, string | null]>): string {
  const labels: Record<string, string> = {
    health: "application health",
    trading: "server trading",
    risk: "risk",
    performance: "performance",
    metrics: "recent events",
    broker: "Binance API",
    logs: "terminal logs",
  };
  return failed.map(([key]) => labels[key] ?? key).join(", ");
}

function EnvironmentChip({ env }: { env: string | null }) {
  const label = formatEnvironment(env);
  const tone =
    env === "production"
      ? "border-warn/50 bg-warn/10 text-warn"
      : env === "testnet"
        ? "border-brand/50 bg-brand/10 text-brand"
        : "text-muted-foreground";
  return (
    <Badge variant="outline" className={`gap-1.5 ${tone}`}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      {label}
    </Badge>
  );
}

function LoadingState() {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6">
      {Array.from({ length: 6 }).map((_, index) => (
        <Skeleton key={index} className="h-28 rounded-xl" />
      ))}
    </div>
  );
}

function FailureState({ onRetry }: { onRetry: () => void }) {
  return (
    <Card>
      <CardContent className="p-8 text-center">
        <XCircle className="mx-auto h-5 w-5 text-loss" />
        <div className="mt-3 text-sm text-loss">The operations snapshot could not be loaded.</div>
        <Button type="button" variant="outline" size="sm" className="mt-4" onClick={onRetry}>
          Try again
        </Button>
      </CardContent>
    </Card>
  );
}

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) {
    const error = new Error(`Request failed (${response.status})`) as Error & { status: number };
    error.status = response.status;
    throw error;
  }
  return response.json() as Promise<T>;
}

function resultError(result: PromiseSettledResult<unknown>, fallback: string): string | null {
  if (result.status === "fulfilled") return null;
  return result.reason instanceof Error ? result.reason.message : fallback;
}

function isHttpError(reason: unknown, status: number): boolean {
  return typeof reason === "object" && reason !== null && "status" in reason && (reason as { status: number }).status === status;
}

function readLatencyHistory(): LatencySample[] {
  try {
    const raw = localStorage.getItem(LATENCY_HISTORY_KEY);
    return raw ? (JSON.parse(raw) as LatencySample[]) : [];
  } catch {
    return [];
  }
}

function persistLatencyHistory(samples: LatencySample[]): LatencySample[] {
  try {
    localStorage.setItem(LATENCY_HISTORY_KEY, JSON.stringify(samples));
  } catch {
    // Session state continues when localStorage is unavailable.
  }
  return samples;
}

async function probeFeed(url: string, signal: AbortSignal): Promise<FeedProbe> {
  const started = Date.now();
  try {
    const response = await fetch(url, { signal, cache: "no-store" });
    const latencyMs = Date.now() - started;
    return {
      latencyMs,
      level: response.ok ? (latencyMs > 500 ? "warning" : "healthy") : "unavailable",
      message: response.ok ? `${latencyMs}ms` : `HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      latencyMs: Date.now() - started,
      level: "unavailable",
      message: error instanceof Error ? error.message : "Network error",
    };
  }
}
