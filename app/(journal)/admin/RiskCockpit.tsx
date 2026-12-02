"use client";

import { AlertCircle, CheckCircle, Info, XCircle } from "lucide-react";
import { Badge } from "@journal/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@journal/components/ui/card";
import { AdminTable, type AdminColumn } from "./AdminTable";

export type RiskStatus = "green" | "yellow" | "red" | "unavailable";

export interface RiskCockpitSnapshot {
  timestamp: number;
  env: "local" | "testnet" | "shadow" | "production";
  sourceAvailable: boolean;
  sourceMessage: string | null;
  account: {
    balanceUsd: number | null;
    equityUsd: number | null;
    usedMarginUsd: number | null;
    freeMarginUsd: number | null;
    unrealizedPnlUsd: number;
  };
  exposure: {
    grossNotionalUsd: number;
    effectiveLeverage: number | null;
    bySymbol: Array<{ symbol: string; notionalUsd: number; percentage: number }>;
  };
  limits: {
    maxOrderNotional: LimitStatus & { currentLabel: string };
    grossExposure: LimitStatus;
    positionCount: LimitStatus;
    dailyLoss: DailyLossStatus;
  };
  pnl: {
    realizedTodayUsd: number;
    unrealizedUsd: number;
    totalTodayUsd: number;
    dailyLossLimitUsd: number | null;
    distanceToDailyLossLimitUsd: number | null;
    distanceToDailyLossLimitPct: number | null;
  };
  positions: RiskPosition[];
}

interface LimitStatus {
  limit: number;
  current: number;
  utilization: number;
  status: RiskStatus;
}

interface DailyLossStatus {
  limitPct: number;
  limitUsd: number;
  currentRealizedUsd: number;
  currentLossPct: number;
  distanceUsd: number;
  distancePct: number;
  utilization: number;
  status: RiskStatus;
}

type RiskPosition = {
  symbol: string;
  side: "long" | "short";
  size: number;
  entryPrice: number;
  currentPrice: number;
  notional: number;
  leverage: number;
  liquidationPrice: number | null;
  liquidationDistancePct: number | null;
  liquidationStatus: RiskStatus;
  unrealizedPnl: number;
};

type ExposureRow = { symbol: string; side: string; notionalUsd: number; percentage: number };

const EXPOSURE_COLUMNS: AdminColumn<ExposureRow>[] = [
  {
    id: "symbol",
    accessorKey: "symbol",
    header: "Symbol",
    cell: ({ getValue }) => <span className="font-medium">{getValue<string>()}</span>,
  },
  { id: "side", accessorKey: "side", header: "Side" },
  {
    id: "notionalUsd",
    accessorKey: "notionalUsd",
    header: "Notional",
    cell: ({ getValue }) => <span className="font-mono">{money(getValue<number>())}</span>,
  },
  {
    id: "percentage",
    accessorKey: "percentage",
    header: "% of Gross",
    cell: ({ getValue }) => <span className="font-mono">{percent(getValue<number>())}</span>,
  },
];

const POSITION_COLUMNS: AdminColumn<RiskPosition>[] = [
  {
    id: "symbol",
    accessorKey: "symbol",
    header: "Symbol",
    cell: ({ getValue }) => <span className="font-medium">{getValue<string>()}</span>,
  },
  {
    id: "side",
    accessorKey: "side",
    header: "Side",
    cell: ({ getValue }) => {
      const side = getValue<RiskPosition["side"]>();
      return <span className={`uppercase ${side === "long" ? "text-profit" : "text-loss"}`}>{side}</span>;
    },
  },
  {
    id: "size",
    accessorKey: "size",
    header: "Size",
    cell: ({ getValue }) => <span className="font-mono">{number(getValue<number>())}</span>,
  },
  {
    id: "entryPrice",
    accessorKey: "entryPrice",
    header: "Entry",
    cell: ({ getValue }) => <span className="font-mono">{price(getValue<number>())}</span>,
  },
  {
    id: "currentPrice",
    accessorKey: "currentPrice",
    header: "Mark",
    cell: ({ getValue }) => <span className="font-mono">{price(getValue<number>())}</span>,
  },
  {
    id: "notional",
    accessorKey: "notional",
    header: "Notional",
    cell: ({ getValue }) => <span className="font-mono">{money(getValue<number>())}</span>,
  },
  {
    id: "leverage",
    accessorKey: "leverage",
    header: "Leverage",
    cell: ({ getValue }) => <span className="font-mono">{multiple(getValue<number>())}</span>,
  },
  {
    id: "liquidationPrice",
    accessorKey: "liquidationPrice",
    header: "Liquidation",
    cell: ({ getValue }) => <span className="font-mono">{nullablePrice(getValue<number | null>())}</span>,
  },
  {
    id: "liquidationDistancePct",
    accessorKey: "liquidationDistancePct",
    header: "Distance",
    cell: ({ getValue }) => (
      <span className="font-mono">{nullablePercent(getValue<number | null>())}</span>
    ),
  },
  {
    id: "unrealizedPnl",
    accessorKey: "unrealizedPnl",
    header: "Unrealized P&L",
    cell: ({ getValue }) => {
      const value = getValue<number>();
      return <span className={`font-mono ${pnlClass(value)}`}>{pnl(value)}</span>;
    },
  },
  {
    id: "liquidationStatus",
    accessorKey: "liquidationStatus",
    header: "Liq Status",
    cell: ({ getValue }) => <StatusBadge status={getValue<RiskStatus>()} />,
  },
];

interface RiskCockpitProps {
  risk: RiskCockpitSnapshot | null;
  loading: boolean;
  error: string | null;
}

export default function RiskCockpit({ risk, loading, error }: RiskCockpitProps) {
  if (loading && !risk) {
    return <RiskMessage>Loading risk and exposure data...</RiskMessage>;
  }

  if (error && !risk) {
    return <RiskMessage tone="red">Failed to load risk data: {error}</RiskMessage>;
  }

  if (!risk) {
    return <RiskMessage>No risk data available</RiskMessage>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <p className="text-xs text-muted-foreground">
          Source: {risk.sourceAvailable ? `${risk.env} server state` : risk.sourceMessage}
        </p>
        {error && <span className="text-xs text-warn">Refresh failed: {error}</span>}
      </div>

      {!risk.sourceAvailable && (
        <div className="flex items-start gap-3 rounded-lg border border-warn/40 bg-warn/10 p-4 text-sm text-warn">
          <Info className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{risk.sourceMessage ?? "No server-side trading state available"}</span>
        </div>
      )}

      <RiskSummaryCards risk={risk} />
      <RiskLimitsTable risk={risk} />
      <SymbolExposureTable risk={risk} />
      <PositionRiskTable risk={risk} />
    </div>
  );
}

export function RiskSummaryCards({ risk }: { risk: RiskCockpitSnapshot }) {
  const cards = [
    ["Gross Exposure", money(risk.exposure.grossNotionalUsd)],
    ["Equity", nullableMoney(risk.account.equityUsd)],
    ["Used Margin", nullableMoney(risk.account.usedMarginUsd)],
    ["Free Margin", nullableMoney(risk.account.freeMarginUsd)],
    ["Effective Leverage", multiple(risk.exposure.effectiveLeverage)],
    ["Realized P&L Today", pnl(risk.pnl.realizedTodayUsd)],
    ["Unrealized P&L", pnl(risk.pnl.unrealizedUsd)],
  ] as const;

  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4 2xl:grid-cols-7">
      {cards.map(([label, value]) => (
        <Card key={label}>
          <CardHeader>
            <CardTitle>{label}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="whitespace-nowrap text-lg font-semibold tnum">{value}</div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

export function RiskLimitsTable({ risk }: { risk: RiskCockpitSnapshot }) {
  const rows = [
    {
      label: "Max Order Notional",
      value: risk.limits.maxOrderNotional,
      currentLabel: risk.limits.maxOrderNotional.currentLabel,
    },
    { label: "Gross Exposure", value: risk.limits.grossExposure },
    { label: "Position Count", value: risk.limits.positionCount },
    {
      label: "Daily Loss",
      value: {
        limit: risk.limits.dailyLoss.limitUsd,
        current: Math.max(0, -risk.limits.dailyLoss.currentRealizedUsd),
        utilization: risk.limits.dailyLoss.utilization,
        status: risk.limits.dailyLoss.status,
      },
    },
  ];

  return (
    <Panel title="Risk Limit Utilization">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[620px] text-left text-sm">
          <thead className="border-b border-border text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Limit</th>
              <th className="px-3 py-2 font-medium">Current</th>
              <th className="px-3 py-2 font-medium">Configured</th>
              <th className="px-3 py-2 font-medium">Utilization</th>
              <th className="px-3 py-2 font-medium">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const status = risk.sourceAvailable ? row.value.status : "unavailable";
              return (
                <tr key={row.label} className="border-b border-border last:border-0">
                  <td className="px-3 py-3">{row.label}</td>
                  <td className="px-3 py-3 font-mono">
                    {risk.sourceAvailable
                      ? row.label === "Position Count" ? number(row.value.current) : money(row.value.current)
                      : "N/A"}
                  </td>
                  <td className="px-3 py-3 font-mono">
                    {row.label === "Position Count" ? number(row.value.limit) : money(row.value.limit)}
                    {row.label === "Daily Loss" && (
                      <span className="ml-1 text-xs text-muted-foreground">({risk.limits.dailyLoss.limitPct}%)</span>
                    )}
                  </td>
                  <td className="px-3 py-3 font-mono">
                    {risk.sourceAvailable ? percent(row.value.utilization * 100) : "N/A"}
                  </td>
                  <td className="px-3 py-3">
                    <StatusBadge status={status} />
                    {row.currentLabel && <div className="mt-1 text-xs text-muted-foreground">{row.currentLabel}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

export function SymbolExposureTable({ risk }: { risk: RiskCockpitSnapshot }) {
  const sides = new Map<string, Set<string>>();
  for (const position of risk.positions) {
    const current = sides.get(position.symbol) ?? new Set<string>();
    current.add(position.side);
    sides.set(position.symbol, current);
  }
  const rows: ExposureRow[] = risk.exposure.bySymbol.map((row) => ({
    symbol: row.symbol,
    side: [...(sides.get(row.symbol) ?? [])].join(" / ") || "—",
    notionalUsd: row.notionalUsd,
    percentage: row.percentage,
  }));

  return (
    <Panel title="Symbol Exposure">
      <AdminTable
        columns={EXPOSURE_COLUMNS}
        data={rows}
        minWidth={520}
        empty="No open symbol exposure"
      />
    </Panel>
  );
}

export function PositionRiskTable({ risk }: { risk: RiskCockpitSnapshot }) {
  return (
    <Panel title="Position-Level Risk">
      <AdminTable
        columns={POSITION_COLUMNS}
        data={risk.positions}
        minWidth={1120}
        empty="No open positions"
      />
    </Panel>
  );
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function StatusBadge({ status }: { status: RiskStatus }) {
  const variant =
    status === "green" ? "profit" : status === "red" ? "loss" : status === "yellow" ? "outline" : "secondary";
  const tone = status === "yellow" ? "border-warn/40 bg-warn/10 text-warn" : "";
  const Icon =
    status === "green" ? CheckCircle : status === "yellow" ? AlertCircle : status === "red" ? XCircle : Info;
  return (
    <Badge variant={variant} className={`gap-1 capitalize ${tone}`}>
      <Icon className="h-3 w-3" />
      {status}
    </Badge>
  );
}

function RiskMessage({ children, tone = "muted" }: { children: React.ReactNode; tone?: "muted" | "red" }) {
  return (
    <Card>
      <CardContent className="p-6 text-sm">
        <span className={tone === "red" ? "text-loss" : "text-muted-foreground"}>{children}</span>
      </CardContent>
    </Card>
  );
}

function money(value: number): string {
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function nullableMoney(value: number | null): string {
  return value == null ? "N/A" : money(value);
}

function pnl(value: number): string {
  return `${value >= 0 ? "+" : ""}${money(value)}`;
}

function pnlClass(value: number): string {
  return value > 0 ? "text-profit" : value < 0 ? "text-loss" : "text-foreground";
}

function number(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 6 });
}

function price(value: number): string {
  return value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 8 });
}

function nullablePrice(value: number | null): string {
  return value == null ? "N/A" : price(value);
}

function percent(value: number): string {
  return `${value.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
}

function nullablePercent(value: number | null): string {
  return value == null ? "N/A" : percent(value);
}

function multiple(value: number | null): string {
  return value == null ? "N/A" : `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}x`;
}
