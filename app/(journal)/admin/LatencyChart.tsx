"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ChartFrame } from "@journal/components/charts/chart-frame";
import { tooltipStyle, useVizTokens } from "@journal/components/charts/tokens";
import type { LatencySample } from "./types";

const timeLabel = (timestamp: number) => new Date(timestamp).toLocaleTimeString();
const chartData = (samples: LatencySample[]) =>
  samples.map((sample) => ({ t: timeLabel(sample.checkedAt), latency: sample.latencyMs }));

/** Binance API round-trip latency over the console's rolling sample window. */
export function LatencyChart({ samples, height = 240 }: { samples: LatencySample[]; height?: number }) {
  const t = useVizTokens();
  if (!t) return <div style={{ height }} />;
  if (samples.length < 2) {
    return (
      <div
        className="flex items-center justify-center rounded-lg bg-muted/40 text-xs text-muted-foreground"
        style={{ height }}
      >
        Collecting latency history…
      </div>
    );
  }

  return (
    <ChartFrame height={height}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={chartData(samples)} margin={{ top: 8, right: 8, bottom: 0, left: 8 }}>
          <defs>
            <linearGradient id="admin-latency-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={t.brand} stopOpacity={0.3} />
              <stop offset="100%" stopColor={t.brand} stopOpacity={0.03} />
            </linearGradient>
          </defs>
          <CartesianGrid stroke={t.gridline} strokeWidth={1} vertical={false} />
          <XAxis
            dataKey="t"
            tick={{ fill: t.inkMuted, fontSize: 11 }}
            tickLine={false}
            axisLine={{ stroke: t.baseline }}
            minTickGap={48}
          />
          <YAxis
            width={52}
            tick={{ fill: t.inkMuted, fontSize: 11 }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(value: number) => `${value}ms`}
          />
          <Tooltip
            contentStyle={tooltipStyle(t)}
            formatter={(value) => [`${Number(value)}ms`, "Latency"]}
            cursor={{ stroke: t.inkMuted, strokeDasharray: "3 3" }}
          />
          <Area
            type="monotone"
            dataKey="latency"
            stroke={t.brand}
            strokeWidth={2}
            fill="url(#admin-latency-fill)"
            dot={false}
            activeDot={{ r: 3 }}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </ChartFrame>
  );
}

/** Axis-free version for the overview tile: shape only, no pointer capture. */
export function LatencySparkline({ samples }: { samples: LatencySample[] }) {
  const t = useVizTokens();
  if (!t || samples.length < 2) return <div className="h-10" aria-hidden="true" />;

  return (
    <div className="pointer-events-none h-10 w-full" aria-hidden="true">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={chartData(samples)} margin={{ top: 2, right: 0, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id="admin-latency-spark" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={t.brand} stopOpacity={0.35} />
              <stop offset="100%" stopColor={t.brand} stopOpacity={0} />
            </linearGradient>
          </defs>
          <Area
            type="monotone"
            dataKey="latency"
            stroke={t.brand}
            strokeWidth={2}
            fill="url(#admin-latency-spark)"
            dot={false}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
