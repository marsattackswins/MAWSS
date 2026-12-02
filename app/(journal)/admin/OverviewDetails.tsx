"use client";

import type { ReactNode } from "react";
import { Badge } from "@journal/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@journal/components/ui/card";
import { StatusDot, formatTime, toneText } from "./console-ui";
import type { RiskCockpitSnapshot } from "./RiskCockpit";
import type {
  MetricsSnapshot,
  PerformanceMetrics,
  StatusTone,
  TerminalLogsSnapshot,
  TradingHealthSnapshot,
} from "./types";

export type OverviewTarget = "risk" | "performance" | "events" | "breakers" | "logs";

type RiskStatus = RiskCockpitSnapshot["limits"]["grossExposure"]["status"];

const riskTone = (status: RiskStatus): StatusTone => {
  if (status === "green") return "healthy";
  if (status === "yellow") return "warning";
  if (status === "red") return "danger";
  return "muted";
};

/** The overview's live detail: the same snapshots the panels read, condensed. */
export function OverviewDetails({
  risk,
  performance,
  metrics,
  tradingHealth,
  terminalLogs,
  onOpen,
}: {
  risk: RiskCockpitSnapshot | null;
  performance: PerformanceMetrics | null;
  metrics: MetricsSnapshot | null;
  tradingHealth: TradingHealthSnapshot | null;
  terminalLogs: TerminalLogsSnapshot | null;
  onOpen: (view: OverviewTarget) => void;
}) {
  return (
    <div className="grid gap-3 xl:grid-cols-2">
      <RiskCard risk={risk} onOpen={() => onOpen("risk")} />
      <PositionsCard risk={risk} onOpen={() => onOpen("risk")} />
      <PerformanceCard performance={performance} onOpen={() => onOpen("performance")} />
      <EventsCard metrics={metrics} onOpen={() => onOpen("events")} />
      <BreakersCard tradingHealth={tradingHealth} onOpen={() => onOpen("breakers")} />
      <LogsCard logs={terminalLogs} onOpen={() => onOpen("logs")} />
    </div>
  );
}

function RiskCard({ risk, onOpen }: { risk: RiskCockpitSnapshot | null; onOpen: () => void }) {
  return (
    <PanelCard title="Risk state" onOpen={onOpen}>
      {!risk ? (
        <Empty>Waiting for the risk snapshot.</Empty>
      ) : !risk.sourceAvailable ? (
        <Empty>{risk.sourceMessage ?? "No server-side risk state."}</Empty>
      ) : (
        <>
          <LimitRow
            label="Gross exposure"
            current={risk.limits.grossExposure.current}
            limit={risk.limits.grossExposure.limit}
            status={risk.limits.grossExposure.status}
          />
          <LimitRow
            label="Daily loss"
            current={Math.max(0, -risk.limits.dailyLoss.currentRealizedUsd)}
            limit={risk.limits.dailyLoss.limitUsd}
            status={risk.limits.dailyLoss.status}
          />
          <LimitRow
            label="Open positions"
            current={risk.limits.positionCount.current}
            limit={risk.limits.positionCount.limit}
            status={risk.limits.positionCount.status}
            count
          />
          <LimitRow
            label="Max order notional"
            current={risk.limits.maxOrderNotional.current}
            limit={risk.limits.maxOrderNotional.limit}
            status={risk.limits.maxOrderNotional.status}
          />
          <div className="flex flex-wrap justify-between gap-2 border-t border-border pt-2 text-xs text-muted-foreground">
            <span>Equity {moneyOr(risk.account.equityUsd)}</span>
            <span>
              Leverage{" "}
              {risk.exposure.effectiveLeverage == null
                ? "N/A"
                : `${risk.exposure.effectiveLeverage}x`}
            </span>
            <span>Unrealized {pnl(risk.account.unrealizedPnlUsd)}</span>
          </div>
        </>
      )}
    </PanelCard>
  );
}

function LimitRow({
  label,
  current,
  limit,
  status,
  count = false,
}: {
  label: string;
  current: number;
  limit: number;
  status: RiskStatus;
  count?: boolean;
}) {
  const tone = riskTone(status);
  return (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span className="flex items-center gap-2 text-muted-foreground">
        <StatusDot tone={tone} />
        {label}
      </span>
      <span className={`font-mono ${toneText(tone)}`}>
        {count ? `${current} / ${limit}` : `${money(current)} / ${money(limit)}`}
      </span>
    </div>
  );
}

function PositionsCard({ risk, onOpen }: { risk: RiskCockpitSnapshot | null; onOpen: () => void }) {
  const positions = risk?.positions ?? [];
  return (
    <PanelCard title="Open positions" onOpen={onOpen}>
      {positions.length === 0 ? (
        <Empty>No open positions.</Empty>
      ) : (
        <>
          {positions.slice(0, 4).map((position) => (
            <div
              key={`${position.symbol}-${position.side}`}
              className="rounded-md bg-muted/40 px-2 py-1.5"
            >
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="flex items-center gap-2">
                  <span className="font-medium">{position.symbol}</span>
                  <Badge
                    variant={position.side === "long" ? "profit" : "loss"}
                    className="text-[10px] uppercase"
                  >
                    {position.side}
                  </Badge>
                </span>
                <span
                  className={`font-mono ${
                    position.unrealizedPnl > 0
                      ? "text-profit"
                      : position.unrealizedPnl < 0
                        ? "text-loss"
                        : ""
                  }`}
                >
                  {pnl(position.unrealizedPnl)}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                <span>Size {number(position.size)}</span>
                <span>Notional {money(position.notional)}</span>
                <span>
                  Liq {position.liquidationPrice == null ? "N/A" : price(position.liquidationPrice)}
                </span>
              </div>
            </div>
          ))}
          {positions.length > 4 && (
            <p className="text-xs text-muted-foreground">
              +{positions.length - 4} more positions
            </p>
          )}
        </>
      )}
    </PanelCard>
  );
}

function PerformanceCard({
  performance,
  onOpen,
}: {
  performance: PerformanceMetrics | null;
  onOpen: () => void;
}) {
  return (
    <PanelCard title="Performance" onOpen={onOpen}>
      {!performance ? (
        <Empty>Performance metrics are unavailable.</Empty>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Stat label="Orders submitted" value={performance.orders.submitted} />
            <Stat label="Filled" value={performance.orders.filled} />
            <Stat
              label="Rejected"
              value={performance.orders.rejected}
              tone={performance.orders.rejected > 0 ? "text-loss" : undefined}
            />
            <Stat label="Fill rate" value={`${performance.orders.fill_rate_pct}%`} />
            <Stat
              label="API errors"
              value={`${performance.api.errors} (${performance.api.error_rate_pct}%)`}
              tone={performance.api.errors > 0 ? "text-warn" : undefined}
            />
            <Stat label="API latency p95" value={ms(performance.api.latency_ms?.p95)} />
          </div>
          <p className="border-t border-border pt-2 text-xs text-muted-foreground">
            Private stream: {performance.websocket.messages} messages,{" "}
            {performance.websocket.reconnects} reconnects. Reconciliation:{" "}
            {performance.reconciliation.runs} runs, {performance.reconciliation.drift_detected}{" "}
            drifts.
          </p>
        </>
      )}
    </PanelCard>
  );
}

function EventsCard({ metrics, onOpen }: { metrics: MetricsSnapshot | null; onOpen: () => void }) {
  const events = (metrics?.recent_events ?? []).slice().reverse().slice(0, 6);
  return (
    <PanelCard title="Recent server events" onOpen={onOpen}>
      {events.length === 0 ? (
        <Empty>No server events recorded yet.</Empty>
      ) : (
        events.map((event, index) => (
          <div
            key={`${event.ts}-${event.type}-${index}`}
            className="flex items-center gap-2 text-sm"
          >
            <span className="w-16 shrink-0 font-mono text-xs text-muted-foreground">
              {formatTime(event.ts)}
            </span>
            <Badge variant="secondary" className="shrink-0 text-[10px]">
              {event.type}
            </Badge>
            <span className="min-w-0 truncate">{event.label}</span>
          </div>
        ))
      )}
    </PanelCard>
  );
}

function BreakersCard({
  tradingHealth,
  onOpen,
}: {
  tradingHealth: TradingHealthSnapshot | null;
  onOpen: () => void;
}) {
  const breakers = tradingHealth?.circuits.breakers ?? [];
  return (
    <PanelCard title="Safety breakers" onOpen={onOpen}>
      {breakers.length === 0 ? (
        <Empty>No circuit breakers registered in this environment.</Empty>
      ) : (
        breakers.slice(0, 5).map((breaker) => {
          const tone: StatusTone =
            breaker.state === "closed"
              ? "healthy"
              : breaker.state === "half-open"
                ? "warning"
                : "danger";
          return (
            <div key={breaker.name} className="flex items-center justify-between gap-3 text-sm">
              <span className="flex items-center gap-2">
                <StatusDot tone={tone} />
                {breaker.name}
              </span>
              <span className="text-xs text-muted-foreground">
                {breaker.state} · {breaker.totalRejections} rejections
              </span>
            </div>
          );
        })
      )}
      {breakers.length > 5 && (
        <p className="text-xs text-muted-foreground">+{breakers.length - 5} more breakers</p>
      )}
    </PanelCard>
  );
}

function LogsCard({ logs, onOpen }: { logs: TerminalLogsSnapshot | null; onOpen: () => void }) {
  const lines = (logs?.lines ?? []).slice(-6);
  return (
    <PanelCard title="Terminal output" onOpen={onOpen}>
      {lines.length === 0 ? (
        <Empty>No terminal output captured yet.</Empty>
      ) : (
        <div className="max-h-36 overflow-hidden rounded-md bg-muted/40 px-2 py-1.5 font-mono text-xs leading-5">
          {lines.map((line) => (
            <div
              key={line.seq}
              className={`truncate ${line.stream === "stderr" ? "text-loss" : "text-muted-foreground"}`}
            >
              <span className="mr-2 text-muted-foreground/50">
                {String(line.seq).padStart(4, "0")}
              </span>
              {line.text}
            </div>
          ))}
        </div>
      )}
    </PanelCard>
  );
}

function PanelCard({
  title,
  onOpen,
  children,
}: {
  title: string;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle>{title}</CardTitle>
        <button
          type="button"
          onClick={onOpen}
          className="text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          View details
        </button>
      </CardHeader>
      <CardContent className="space-y-2">{children}</CardContent>
    </Card>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="py-6 text-center text-sm text-muted-foreground">{children}</p>;
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: string | number;
  tone?: string;
}) {
  return (
    <div className="rounded-md bg-muted/40 px-2 py-1.5">
      <div className="text-[10px] uppercase tracking-[0.08em] text-muted-foreground">{label}</div>
      <div className={`tnum text-sm font-semibold ${tone ?? ""}`}>{value}</div>
    </div>
  );
}

function money(value: number): string {
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function moneyOr(value: number | null): string {
  return value == null ? "N/A" : money(value);
}

function pnl(value: number): string {
  return `${value >= 0 ? "+" : ""}${money(value)}`;
}

function number(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 6 });
}

function price(value: number): string {
  return value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 8 });
}

function ms(value: number | string | null | undefined): string {
  return value == null ? "N/A" : `${value}ms`;
}
