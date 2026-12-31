"use client";

import { OrderPanel } from "@/components/trading/OrderPanel";
import { PositionsPanel, TradingMetrics } from "@/components/trading/PositionsPanel";
import { liveApi } from "@/lib/live/api";
import { disconnectLiveBroker, profileLabel, profilePhaseLabel } from "@/lib/live/bridge";
import { useLiveStore } from "@/lib/live/store";
import type { LiveProfileId, LiveProfilePhase } from "@/lib/live/types";
import type { BrokerId } from "@/lib/brokers";
import { useAppStore } from "@/lib/store";
import {
  buildFpsDiagnosticReport,
  computeFpsStats,
  filledFpsBars,
  formatFpsTooltip,
  gpuLabel,
  gpuTone,
  useFpsMeter,
  type FpsTone,
  type GpuInfo,
} from "@/lib/perf/fps-meter";
import { timezoneIana } from "@/lib/timezone";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronRight, Check, Copy, LogOut, Plug, SlidersHorizontal } from "lucide-react";

export const PANEL_TABS = [
  { id: "positions", label: "Positions" },
  { id: "orders", label: "Orders" },
  { id: "orderHistory", label: "Order History" },
  { id: "balanceHistory", label: "Balance History" },
  { id: "performance", label: "Performance" },
] as const;

export const PANEL_TOOLBAR_HEIGHT = 32;
/**
 * Compact uppercase tab label. The active tab gets a toned-down fill block
 * (set inline), so the open tab reads at a glance without a bright accent.
 */
export const PANEL_TAB_CLASS =
  "relative box-border flex h-[24px] min-h-[24px] shrink-0 appearance-none items-center justify-center whitespace-nowrap rounded-[3px] bg-transparent px-2 py-0 text-[length:var(--app-fs-10)] font-semibold uppercase leading-none tracking-[0.06em] outline-none transition-colors focus:outline-none focus-visible:ring-0";

export function isPanelTabActive(tab: string, open: boolean, itemId: string): boolean {
  return tab === itemId && open;
}

const TAB_H = PANEL_TOOLBAR_HEIGHT;

function availablePanelHeight(section: HTMLElement | null): number {
  const parentHeight = section?.parentElement?.clientHeight || window.innerHeight;
  const next = section?.nextElementSibling;
  const replayHeight = next instanceof HTMLElement ? next.offsetHeight : 0;
  return Math.max(160, parentHeight - replayHeight);
}

function applicationHeight(section: HTMLElement | null): number {
  const shell = section?.closest<HTMLElement>("[data-app-shell]");
  return shell?.clientHeight || window.innerHeight;
}

export function panelHeightLimit(availableHeight: number, applicationHeight: number): number {
  return Math.max(0, Math.min(availableHeight, Math.round(applicationHeight / 2)));
}

function sectionHeightLimit(section: HTMLElement | null): number {
  return panelHeightLimit(availablePanelHeight(section), applicationHeight(section));
}

/** Compact panel stamp: "Sep 14 · 3:44 PM" (no year, per the toolbar design). */
export function formatPanelDateTime(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezoneIana(timezone),
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  })
    .format(date)
    .replace(",", " ·");
}

function PanelDateTime() {
  const timezone = useAppStore((s) => s.chartSettings.timezone);
  const [value, setValue] = useState("");

  useEffect(() => {
    const update = () => {
      setValue(formatPanelDateTime(new Date(), timezone));
    };
    update();
    const id = window.setInterval(update, 1_000);
    return () => window.clearInterval(id);
  }, [timezone]);

  return (
    <time
      className="ml-1 shrink-0 whitespace-nowrap pl-2 pr-1 text-[length:var(--app-fs-11)] text-(--app-meta)"
      dateTime={value || undefined}
      aria-label="Current date and time"
    >
      {value || "—"}
    </time>
  );
}

type LiveAttachmentSnapshot = {
  attached: boolean;
  phase: LiveProfilePhase;
  ready: boolean;
};

/**
 * The panel follows confirmed attachment, not a requested or selected profile.
 * During a live switch, `attached` remains true only for the prior confirmed
 * attachment, so that panel stays visible until the replacement is ready.
 */
export function hasConfirmedBroker(
  connected: BrokerId | null,
  live: LiveAttachmentSnapshot,
): boolean {
  if (connected !== "binance" || !live.attached) return false;
  return live.phase === "ready" || live.phase === "degraded" || live.phase === "switching";
}

type StatusTone = "blue" | "green" | "yellow" | "red";
type ChipTone = StatusTone | "muted";
type ValueTone = ChipTone | "plain";

const TONE_TOKEN: Record<StatusTone, string> = {
  blue: "var(--app-accent)",
  green: "var(--app-up)",
  yellow: "var(--app-warn)",
  red: "var(--app-down)",
};

/** Toned-down signal colors: mix each tone with the text color so nothing glows. */
function toneColor(tone: ValueTone): string {
  if (tone === "plain") return "var(--app-text)";
  if (tone === "muted") return "var(--app-muted)";
  return `color-mix(in srgb, ${TONE_TOKEN[tone]} 72%, var(--app-text))`;
}

/** Theme-safe menu block surfaces: every palette gets a visible block on its menu. */
const MENU_BLOCK_BG = "color-mix(in srgb, var(--app-hover) 55%, var(--app-menu))";
const MENU_HEADER_BG = "color-mix(in srgb, var(--app-hover) 28%, var(--app-menu))";
const MENU_BADGE_BG = "color-mix(in srgb, var(--app-hover) 40%, var(--app-menu))";

function StatusDot({ tone, pulse = false }: { tone: ChipTone; pulse?: boolean }) {
  const dot = tone === "muted" ? "var(--app-faint)" : toneColor(tone);
  return (
    <span className="relative inline-flex h-1.5 w-1.5 shrink-0">
      {pulse ? (
        <span
          className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-40"
          style={{ backgroundColor: dot }}
        />
      ) : null}
      <span
        className="relative inline-flex h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: dot }}
      />
    </span>
  );
}

/** Small uppercase caption that names a zone of the account menu. */
function MenuSectionLabel({ children }: { children: string }) {
  return (
    <div className="px-0.5 pb-1.5 text-[length:var(--app-fs-9)] font-semibold uppercase tracking-[0.12em] text-(--app-faint)">
      {children}
    </div>
  );
}

/** One line inside a status card: short label on the left, toned value on the right. */
function StatusDetail({
  label,
  short,
  value,
  tone,
  pulse = false,
}: {
  label: string;
  short?: string;
  value: string;
  tone: ValueTone;
  pulse?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-1.5 text-[length:var(--app-fs-11)] leading-[var(--app-lh-16)]">
      <span className="shrink-0 text-(--app-meta)">{short ?? label}</span>
      <span
        className="inline-flex min-w-0 items-center gap-1 truncate font-semibold tabular-nums"
        style={{ color: toneColor(tone) }}
        title={`${label}: ${value}`}
      >
        {pulse ? <StatusDot tone={tone === "plain" ? "muted" : tone} pulse /> : null}
        {value}
      </span>
    </div>
  );
}

/** Bordered action block with an icon, title, subtitle and chevron. */
function ActionCard({
  icon,
  title,
  subtitle,
  selected,
  onSelect,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  subtitle: string;
  selected: boolean;
  onSelect: () => void;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      data-selected={selected}
      onMouseEnter={onSelect}
      onClick={onClick}
      className="flex w-full items-center gap-2.5 rounded-[8px] border px-2.5 py-2 text-left outline-none transition-colors"
      style={{
        borderColor: "var(--app-border)",
        background: selected ? "var(--app-hover)" : "transparent",
      }}
    >
      <span
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] border"
        style={{
          borderColor: "var(--app-border)",
          background: MENU_BLOCK_BG,
          color: selected ? "var(--app-text)" : "var(--app-muted)",
        }}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[length:var(--app-fs-12)] font-medium leading-[var(--app-lh-16)] text-(--app-text)">
          {title}
        </span>
        <span className="block truncate text-[length:var(--app-fs-10)] leading-[var(--app-lh-14)] text-(--app-meta)">
          {subtitle}
        </span>
      </span>
      <ChevronRight
        size={14}
        className="shrink-0"
        style={{ color: selected ? "var(--app-text)" : "var(--app-muted)" }}
      />
    </button>
  );
}

const FPS_BAR_COUNT = 14;

function fpsAccentColor(tone: FpsTone): string {
  return tone === "muted" ? "var(--app-muted)" : TONE_TOKEN[tone];
}

/**
 * Device-pixel-locked segmented bar meter on <canvas>. Every bar and gap is
 * snapped to integer physical pixels (`devicePixelRatio`), so bars stay
 * razor-sharp with identical width and spacing at any browser zoom level.
 */
function FpsBarMeter({
  litBars,
  tone,
  height = 11,
}: {
  litBars: number;
  tone: FpsTone;
  height?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fallbackWidth = FPS_BAR_COUNT * 3 - 1;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const barPx = Math.max(1, Math.round(2 * dpr));
      const gapPx = Math.max(1, Math.round(1 * dpr));
      const stepPx = barPx + gapPx;
      const totalPxW = FPS_BAR_COUNT * stepPx - gapPx;
      const totalPxH = Math.max(1, Math.round(height * dpr));

      if (canvas.width !== totalPxW) canvas.width = totalPxW;
      if (canvas.height !== totalPxH) canvas.height = totalPxH;
      canvas.style.width = `${totalPxW / dpr}px`;
      canvas.style.height = `${totalPxH / dpr}px`;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const styles = getComputedStyle(canvas);
      const tokenVar =
        tone === "green"
          ? "--app-up"
          : tone === "yellow"
            ? "--app-warn"
            : tone === "red"
              ? "--app-down"
              : "--app-muted";
      const litColor =
        styles.getPropertyValue(tokenVar).trim() ||
        (tone === "green"
          ? "#089981"
          : tone === "yellow"
            ? "#f0b90b"
            : tone === "red"
              ? "#f23645"
              : "#757882");

      ctx.clearRect(0, 0, totalPxW, totalPxH);
      for (let i = 0; i < FPS_BAR_COUNT; i++) {
        ctx.fillStyle = i < litBars ? litColor : "rgba(128, 128, 128, 0.2)";
        ctx.fillRect(i * stepPx, 0, barPx, totalPxH);
      }
    };

    draw();
    window.addEventListener("resize", draw);
    const themeObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(draw);
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-theme"],
    });
    return () => {
      window.removeEventListener("resize", draw);
      themeObserver?.disconnect();
    };
  }, [litBars, tone, height]);

  return (
    <canvas
      ref={canvasRef}
      width={fallbackWidth}
      height={height}
      style={{ width: fallbackWidth, height }}
      className="block shrink-0"
      aria-hidden
    />
  );
}

const TIMELINE_SLOTS = 30;
const TIMELINE_GROUP = 10;

/**
 * 30-second segmented timeline / heartbeat bar on a device-pixel-locked
 * <canvas>, with taller vertical tick dividers every 10s (0s, 10s, 20s, 30s).
 */
function TimelineBarMeter({
  history,
}: {
  history: readonly FpsTone[];
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const height = 14;
  // 30 bars * 2px + 29 gaps * 1px + 4 dividers * 3px ≈ 101px fallback
  const fallbackWidth = 103;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const barPx = Math.max(1, Math.round(2 * dpr));
      const gapPx = Math.max(1, Math.round(1 * dpr));
      const divPx = Math.max(1, Math.round(1 * dpr));
      const divPadPx = Math.max(1, Math.round(2 * dpr));
      const totalPxH = Math.max(1, Math.round(height * dpr));
      const barH = Math.max(1, Math.round(10 * dpr));
      const barY = Math.floor((totalPxH - barH) / 2);

      // Layout: [div][pad] [10 bars] [pad][div][pad] [10 bars] [pad][div][pad] [10 bars] [pad][div]
      const groupW = TIMELINE_GROUP * barPx + (TIMELINE_GROUP - 1) * gapPx;
      const totalPxW =
        4 * divPx + 6 * divPadPx + 3 * groupW;

      if (canvas.width !== totalPxW) canvas.width = totalPxW;
      if (canvas.height !== totalPxH) canvas.height = totalPxH;
      canvas.style.width = `${totalPxW / dpr}px`;
      canvas.style.height = `${totalPxH / dpr}px`;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const styles = getComputedStyle(canvas);
      const upColor = styles.getPropertyValue("--app-up").trim() || "#089981";
      const warnColor = styles.getPropertyValue("--app-warn").trim() || "#f0b90b";
      const downColor = styles.getPropertyValue("--app-down").trim() || "#f23645";
      const unlitColor = "rgba(128, 128, 128, 0.2)";
      const divColor = "rgba(160, 165, 175, 0.45)";

      const colorFor = (t: FpsTone | undefined) =>
        t === "green"
          ? upColor
          : t === "yellow"
            ? warnColor
            : t === "red"
              ? downColor
              : unlitColor;

      ctx.clearRect(0, 0, totalPxW, totalPxH);

      const offset = Math.max(0, TIMELINE_SLOTS - history.length);
      let x = 0;
      for (let g = 0; g < 3; g++) {
        // Leading divider for group g
        ctx.fillStyle = divColor;
        ctx.fillRect(x, 0, divPx, totalPxH);
        x += divPx + divPadPx;

        for (let k = 0; k < TIMELINE_GROUP; k++) {
          const slotIdx = g * TIMELINE_GROUP + k;
          const histIdx = slotIdx - offset;
          const tone = histIdx >= 0 ? history[histIdx] : undefined;
          ctx.fillStyle = colorFor(tone);
          ctx.fillRect(x, barY, barPx, barH);
          x += barPx + (k < TIMELINE_GROUP - 1 ? gapPx : 0);
        }

        x += divPadPx;
      }
      // Trailing divider at 30s
      ctx.fillStyle = divColor;
      ctx.fillRect(x, 0, divPx, totalPxH);
    };

    draw();
    window.addEventListener("resize", draw);
    const themeObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(draw);
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-theme"],
    });
    return () => {
      window.removeEventListener("resize", draw);
      themeObserver?.disconnect();
    };
  }, [history]);

  return (
    <canvas
      ref={canvasRef}
      width={fallbackWidth}
      height={height}
      style={{ width: fallbackWidth, height }}
      className="block shrink-0"
      aria-hidden
    />
  );
}

/**
 * Compact FPS & refresh-rate trigger: segmented vertical bar meter, WebGL2/GPU
 * lamp, and live FPS readout. Clicking opens the display/performance card.
 */
export function FpsBadge({
  fps,
  refreshRate,
  lateFrames = 0,
  gpu = { status: "unknown", webgl2: false, renderer: null },
  open,
  onToggle,
}: {
  fps: number;
  refreshRate: number;
  lateFrames?: number;
  gpu?: GpuInfo;
  open: boolean;
  onToggle: () => void;
}) {
  const stats = computeFpsStats(fps, refreshRate, lateFrames);
  const litBars = filledFpsBars(stats.fps, stats.refreshRate, FPS_BAR_COUNT);
  const accent = fpsAccentColor(stats.tone);
  const lampTone = gpu.status === "unknown" ? stats.tone : gpuTone(gpu.status);
  const lampColor = fpsAccentColor(lampTone);
  const activeTone = stats.tone === "muted" ? "blue" : stats.tone;

  return (
    <button
      type="button"
      data-status="fps"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={onToggle}
      title={formatFpsTooltip(stats, gpu)}
      className="inline-flex h-[24px] shrink-0 items-center gap-1.5 rounded-[4px] border px-1.5 text-[length:var(--app-fs-10)] outline-none transition-colors hover:brightness-110 focus-visible:ring-1 focus-visible:ring-(--app-accent)"
      style={
        open
          ? {
              borderColor: `color-mix(in srgb, ${TONE_TOKEN[activeTone]} 65%, var(--app-border))`,
              background: `color-mix(in srgb, ${TONE_TOKEN[activeTone]} 18%, var(--app-menu))`,
              boxShadow: `0 0 0 1px color-mix(in srgb, ${TONE_TOKEN[activeTone]} 40%, transparent), inset 0 1px 0 color-mix(in srgb, var(--app-text) 8%, transparent)`,
            }
          : {
              borderColor: "var(--app-border)",
              background: MENU_BADGE_BG,
            }
      }
    >
      <FpsBarMeter litBars={litBars} tone={stats.tone} />
      <span
        className="mt-[3px] h-1.5 w-1.5 shrink-0 self-start rounded-full"
        style={{ backgroundColor: lampColor }}
        aria-hidden
      />
      <span
        className="font-semibold uppercase leading-none tracking-[0.04em] tabular-nums"
        style={{ color: accent }}
      >
        {stats.fps > 0 ? `${stats.fps} FPS` : "— FPS"}
      </span>
    </button>
  );
}

/**
 * Unified bottom-bar trigger: combines the live FPS / GPU meter and the broker
 * environment badge into a single interactive pill. Clicking anywhere on it
 * opens the unified status & diagnostics card.
 */
export function UnifiedStatusBadge({
  envName,
  envTone,
  detail,
  pingMs = null,
  pingTone = "muted",
  fps,
  refreshRate,
  lateFrames = 0,
  gpu = { status: "unknown", webgl2: false, renderer: null },
  open,
  onToggle,
}: {
  envName: string;
  envTone: StatusTone;
  detail: string;
  pingMs?: number | null;
  pingTone?: ChipTone;
  fps: number;
  refreshRate: number;
  lateFrames?: number;
  gpu?: GpuInfo;
  open: boolean;
  onToggle: () => void;
}) {
  const stats = computeFpsStats(fps, refreshRate, lateFrames);
  const litBars = filledFpsBars(stats.fps, stats.refreshRate, FPS_BAR_COUNT);
  const accent = fpsAccentColor(stats.tone);
  const lampTone = gpu.status === "unknown" ? stats.tone : gpuTone(gpu.status);
  const lampColor = fpsAccentColor(lampTone);

  return (
    <button
      type="button"
      data-status="unified"
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={onToggle}
      className="inline-flex h-[24px] shrink-0 items-center gap-1.5 rounded-[4px] border pl-1.5 pr-1 text-[length:var(--app-fs-10)] outline-none transition-colors hover:brightness-110 focus-visible:ring-0"
      style={{
        borderColor: "var(--app-border)",
        background: open ? MENU_BLOCK_BG : MENU_BADGE_BG,
      }}
    >
      <span
        data-status="fps"
        title={formatFpsTooltip(stats, gpu)}
        className="inline-flex items-center gap-1.5"
      >
        <FpsBarMeter litBars={litBars} tone={stats.tone} />
        <span
          className="mt-[3px] h-1.5 w-1.5 shrink-0 self-start rounded-full"
          style={{ backgroundColor: lampColor }}
          aria-hidden
        />
        <span
          className="font-semibold uppercase leading-none tracking-[0.04em] tabular-nums"
          style={{ color: accent }}
        >
          {stats.fps > 0 ? `${stats.fps} FPS` : "— FPS"}
        </span>
      </span>
      <span className="h-3 w-px shrink-0 bg-(--app-border)" aria-hidden />
      <span
        data-status="account"
        title={detail}
        className="inline-flex items-center gap-1.5 rounded-[3px] border px-1.5 py-[3px] text-[length:var(--app-fs-10)] font-semibold uppercase leading-none tracking-[0.06em]"
        style={{
          color: toneColor(envTone),
          borderColor: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 32%, transparent)`,
          background: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 10%, transparent)`,
        }}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: toneColor(envTone) }}
        />
        {envName}
      </span>
      <span
        data-status="ping"
        title={pingMs == null ? "Ping: measuring" : `Ping: ${pingMs} ms`}
        className="font-semibold leading-none tracking-[0.04em] tabular-nums"
        style={{ color: pingTone === "muted" ? "var(--app-muted)" : TONE_TOKEN[pingTone] }}
      >
        {pingMs == null ? "—" : `${pingMs}ms`}
      </span>
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        <ChevronDown
          size={11}
          className={`transition-transform duration-150 ${
            open ? "rotate-180 text-(--app-text)" : "text-(--app-muted)"
          }`}
        />
      </span>
    </button>
  );
}

/**
 * The account trigger: the environment badge and a chevron only.
 * Connection, order gate, stream and book details live in the menu that the
 * badge opens, together with Switch account / Connect to a broker, Admin
 * console and Log out.
 */
export function AccountBadge({
  envName,
  envTone,
  detail,
  open,
  onToggle,
}: {
  envName: string;
  envTone: StatusTone;
  detail: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      data-status="account"
      title={detail}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={onToggle}
      className="inline-flex h-[24px] items-center gap-1.5 rounded-[4px] border pl-1 pr-1 text-[length:var(--app-fs-10)] outline-none transition-colors hover:brightness-110 focus-visible:ring-1 focus-visible:ring-(--app-accent)"
      style={
        open
          ? {
              borderColor: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 65%, var(--app-border))`,
              background: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 18%, var(--app-menu))`,
              boxShadow: `0 0 0 1px color-mix(in srgb, ${TONE_TOKEN[envTone]} 40%, transparent), inset 0 1px 0 color-mix(in srgb, var(--app-text) 8%, transparent)`,
            }
          : {
              borderColor: "var(--app-border)",
              background: MENU_BADGE_BG,
            }
      }
    >
      <span
        className="inline-flex items-center gap-1.5 rounded-[3px] border px-1.5 py-[3px] text-[length:var(--app-fs-10)] font-semibold uppercase leading-none tracking-[0.06em]"
        style={{
          color: toneColor(envTone),
          borderColor: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 32%, transparent)`,
          background: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 10%, transparent)`,
        }}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: toneColor(envTone) }}
        />
        {envName}
      </span>
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        <ChevronDown
          size={11}
          className={`transition-transform duration-150 ${
            open ? "rotate-180 text-(--app-text)" : "text-(--app-muted)"
          }`}
        />
      </span>
    </button>
  );
}
function LiveStatusIndicator() {
  const envLabel = useLiveStore((s) => s.envLabel);
  const liveProfileId = useLiveStore((s) => s.profileId);
  const livePhase = useLiveStore((s) => s.phase);
  const liveReady = useLiveStore((s) => s.ready);
  const health = useLiveStore((s) => s.health);
  const stream = useLiveStore((s) => s.stream);
  const setBrokerDialogOpen = useAppStore((s) => s.setBrokerDialogOpen);
  const connectedBroker = useAppStore((s) => s.connectedBroker);
  const router = useRouter();
  const setBottomOpen = useAppStore((s) => s.setBottomOpen);
  const { snapshot, gpu } = useFpsMeter();
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [pingStreamHistory, setPingStreamHistory] = useState<FpsTone[]>([]);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuPanelRef = useRef<HTMLDivElement>(null);

  const decision = health?.execution;
  const canSubmit = decision?.canSubmit === true;
  const frozen = decision?.frozen === true;
  const frozenReason = decision?.frozenReason;
  const killSwitch = decision?.killSwitch === true;
  const streamOn = stream?.connected === true;
  const connectionReady = liveReady && livePhase === "ready";
  const accountConnected = connectedBroker === "binance" && connectionReady;

  const env = envLabel ?? "Binance";
  const isProduction = /prod/i.test(env);
  const envTone: StatusTone = isProduction ? "green" : /test/i.test(env) ? "yellow" : "blue";
  const envName = isProduction ? "Live" : /test/i.test(env) ? "Testnet" : env;

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Node)) return;
      if (!menuRef.current?.contains(e.target)) setMenuOpen(false);
    };
    const id = window.setTimeout(() => {
      window.addEventListener("mousedown", onDown);
    }, 0);
    return () => {
      window.clearTimeout(id);
      window.removeEventListener("mousedown", onDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    setActiveIndex(0);
    menuPanelRef.current?.focus();
  }, [menuOpen]);

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(id);
  }, [copied]);

  const conn: { tone: ChipTone; pulse: boolean; value: string } = connectionReady
    ? { tone: "green", pulse: false, value: "Ready" }
    : livePhase === "switching"
      ? { tone: "yellow", pulse: true, value: "Switching…" }
      : livePhase === "failed" || livePhase === "detached"
        ? { tone: "red", pulse: false, value: "Offline" }
        : { tone: "yellow", pulse: true, value: "Connecting…" };

  const ord: { tone: ChipTone; value: string } = killSwitch
    ? { tone: "red", value: "Kill switch on" }
    : frozen
      ? { tone: "red", value: "Frozen" }
      : decision == null
        ? { tone: "muted", value: "Checking" }
        : canSubmit
          ? { tone: "green", value: "Allowed" }
          : { tone: "yellow", value: "Blocked" };

  const live: { tone: ChipTone; value: string } =
    stream == null
      ? { tone: "muted", value: "Checking" }
      : streamOn
        ? { tone: "green", value: "Live" }
        : { tone: "red", value: "Down" };

  // Ping is the measured round-trip time to Binance; clock offset is the
  // measured difference between local and exchange time.
  const clock = health?.signals?.clock ?? null;
  const pingMs = clock != null && typeof clock.rttMs === "number" ? Math.round(clock.rttMs) : null;
  const pingTone: ChipTone =
    pingMs == null
      ? "muted"
      : pingMs <= 100
        ? "green"
        : pingMs <= 400
          ? "yellow"
          : "red";
  const clockOffsetMs = clock ? Math.abs(clock.offsetMs) : null;
  const clockTone: ChipTone =
    clockOffsetMs == null
      ? "muted"
      : clockOffsetMs <= 250
        ? "green"
        : clockOffsetMs <= 1_000
          ? "yellow"
          : "red";

  const currentHeartbeatTone: FpsTone =
    !streamOn || !connectionReady ? "red" : pingTone;

  const heartbeatRef = useRef<FpsTone>(currentHeartbeatTone);
  heartbeatRef.current = currentHeartbeatTone;

  useEffect(() => {
    setPingStreamHistory([heartbeatRef.current]);
    const id = window.setInterval(() => {
      setPingStreamHistory((prev) => {
        const next = prev.length >= TIMELINE_SLOTS ? prev.slice(1) : [...prev];
        next.push(heartbeatRef.current);
        return next;
      });
    }, 1_000);
    return () => window.clearInterval(id);
  }, []);


  const detail = [
    liveProfileId ? profileLabel(liveProfileId as LiveProfileId) : "Trading environment",
    `Connection: ${conn.value}`,
    `Orders: ${ord.value}`,
    `Stream: ${live.value}`,
    frozen && frozenReason ? frozenReason : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const ACTION_COUNT = 3;
  const runAction = (index: number) => {
    setMenuOpen(false);
    if (index === 0) setBrokerDialogOpen(true);
    else if (index === 1) {
      router.push("/admin");
    }
    else {
      void disconnectLiveBroker();
      setBottomOpen(false);
    }
  };
  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setMenuOpen(false);
      return;
    }
    if (e.target instanceof HTMLButtonElement && (e.key === "Enter" || e.key === " ")) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % ACTION_COUNT);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => (i + ACTION_COUNT - 1) % ACTION_COUNT);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      runAction(activeIndex);
    }
  };

  const toggleKillSwitch = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await liveApi.setGates({ killSwitch: !killSwitch });
      const meta = await liveApi.meta();
      useLiveStore.getState().setHealth(meta.health);
    } catch {
      useLiveStore.getState().notify("error", "Failed to update kill switch");
    } finally {
      setBusy(false);
    }
  };

  const fpsStats = computeFpsStats(snapshot.fps, snapshot.refreshRate, snapshot.lateFrames);
  const fpsLitBars = filledFpsBars(fpsStats.fps, fpsStats.refreshRate, FPS_BAR_COUNT);
  const fpsAccent = fpsAccentColor(fpsStats.tone);
  const fpsBadgeTone = fpsStats.tone === "muted" ? "blue" : fpsStats.tone;
  const gTone = gpuTone(gpu.status);
  const lateTone: FpsTone =
    fpsStats.fps === 0
      ? "muted"
      : fpsStats.lateFrames === 0
        ? "green"
        : fpsStats.lateFrames <= 3
          ? "yellow"
          : "red";
  const fpsHint =
    gpu.status === "unavailable" || gpu.status === "software"
      ? "Hardware acceleration is off or unavailable — charts fall back to CPU rendering."
      : fpsStats.tone === "red"
        ? "Frame rate is well below display rate — check power mode, GPU load, or display Hz."
        : null;

  const handleCopyDiagnostics = async () => {
    const report = buildFpsDiagnosticReport(fpsStats, gpu);
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
    } catch {
      // Clipboard may be blocked in non-secure contexts; ignore silently.
    }
  };

  return (
    <div className="relative flex shrink-0 items-center gap-1.5" ref={menuRef}>
      <UnifiedStatusBadge
        envName={envName}
        envTone={envTone}
        detail={detail}
        pingMs={pingMs}
        pingTone={pingTone}
        fps={snapshot.fps}
        refreshRate={snapshot.refreshRate}
        lateFrames={snapshot.lateFrames}
        gpu={gpu}
        open={menuOpen}
        onToggle={() => setMenuOpen((v) => !v)}
      />
      {menuOpen && (
        <div
          ref={menuPanelRef}
          tabIndex={-1}
          className="absolute bottom-full left-0 right-0 z-50 mb-1.5 max-h-[calc(100vh-56px)] overflow-y-auto overflow-x-hidden rounded-[12px] border shadow-(--app-shadow-menu) outline-none"
          role="menu"
          aria-label="Account and performance menu"
          style={{ borderColor: "var(--app-border)", background: "var(--app-menu)" }}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={onMenuKeyDown}
        >
            {/* Zone 1: environment & FPS header */}
            <div
              className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5"
              style={{ borderColor: "var(--app-border)", background: MENU_HEADER_BG }}
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: toneColor(envTone) }}
                />
                <span className="truncate text-[length:var(--app-fs-13)] font-semibold text-(--app-text)">
                  {envName}
                </span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5">
                <span
                  className="rounded-[5px] border px-1.5 py-[3px] text-[length:var(--app-fs-9)] font-semibold uppercase leading-none tracking-[0.08em]"
                  style={{
                    color: fpsAccent,
                    borderColor: `color-mix(in srgb, ${TONE_TOKEN[fpsBadgeTone]} 32%, transparent)`,
                    background: `color-mix(in srgb, ${TONE_TOKEN[fpsBadgeTone]} 8%, transparent)`,
                  }}
                >
                  {fpsStats.fps > 0 ? `${fpsStats.fps} FPS` : fpsStats.statusLabel}
                </span>
                <span
                  className="rounded-[5px] border px-1.5 py-[3px] text-[length:var(--app-fs-9)] font-semibold uppercase leading-none tracking-[0.08em]"
                  style={{
                    color: toneColor(envTone),
                    borderColor: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 32%, transparent)`,
                    background: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 8%, transparent)`,
                  }}
                >
                  {profilePhaseLabel(livePhase)}
                </span>
              </span>
            </div>

            {/* Zone 2: broker status rows */}
            <div className="space-y-1 px-3.5 py-2.5">
              <StatusDetail label="Connection" value={conn.value} tone={conn.tone} pulse={conn.pulse} />
              <StatusDetail label="Orders" value={ord.value} tone={ord.tone} />
              <StatusDetail label="Stream" value={live.value} tone={live.tone} />
              <StatusDetail
                label="Ping"
                value={pingMs == null ? "—" : `${pingMs}ms`}
                tone={pingTone}
              />
              <StatusDetail
                label="Clock offset"
                value={clockOffsetMs == null ? "—" : `${clockOffsetMs}ms`}
                tone={clockTone}
                pulse={clockOffsetMs != null}
              />
              <div className="flex items-center justify-between gap-2 pt-1.5">
                <TimelineBarMeter history={pingStreamHistory} />
                <span className="text-[length:var(--app-fs-10)] font-semibold tabular-nums text-(--app-meta)">
                  {streamOn ? "30s heartbeat" : "Stream down"}
                </span>
              </div>
              {frozen && frozenReason ? (
                <div className="pt-1 text-[length:var(--app-fs-10)] leading-4 text-(--app-meta)">{frozenReason}</div>
              ) : null}
            </div>

            {/* Zone 3: display & FPS rows */}
            <div className="border-t px-3.5 py-2.5" style={{ borderColor: "var(--app-border)" }}>
              <MenuSectionLabel>Display &amp; FPS</MenuSectionLabel>
              <div className="space-y-1">
                <StatusDetail
                  label="App FPS"
                  value={fpsStats.fps > 0 ? `${fpsStats.fps} FPS` : "—"}
                  tone={fpsStats.tone}
                />
                <StatusDetail
                  label="Refresh rate"
                  value={`${fpsStats.refreshRate} Hz`}
                  tone="plain"
                />
                <StatusDetail
                  label="Frame time"
                  value={fpsStats.fps > 0 ? `${fpsStats.frameTimeMs.toFixed(1)} ms` : "—"}
                  tone={fpsStats.tone}
                />
                <StatusDetail
                  label="Frame budget"
                  value={`${fpsStats.budgetMs.toFixed(1)} ms`}
                  tone="muted"
                />
                <StatusDetail
                  label="Late frames"
                  value={fpsStats.fps > 0 ? String(fpsStats.lateFrames) : "—"}
                  tone={lateTone}
                />
                <StatusDetail
                  label="Renderer"
                  value={gpuLabel(gpu.status)}
                  tone={gTone}
                />
                {gpu.renderer ? (
                  <StatusDetail label="GPU" value={gpu.renderer} tone="muted" />
                ) : null}
                <div className="flex items-center justify-between gap-2 pt-1.5">
                  <TimelineBarMeter history={snapshot.history} />
                  <span className="text-[length:var(--app-fs-10)] font-semibold tabular-nums text-(--app-meta)">
                    {fpsStats.fps > 0
                      ? `${fpsStats.fps} / ${fpsStats.refreshRate} Hz`
                      : `${fpsStats.refreshRate} Hz`}
                  </span>
                </div>
              </div>
              {fpsHint ? (
                <div className="pt-1.5 text-[length:var(--app-fs-10)] leading-[var(--app-lh-14)] text-(--app-meta)">
                  {fpsHint}
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  void handleCopyDiagnostics();
                }}
                className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-[6px] border px-2.5 py-1.5 text-[length:var(--app-fs-11)] font-medium text-(--app-text) outline-none transition-colors hover:bg-(--app-hover)"
                style={{ borderColor: "var(--app-border)", background: MENU_BLOCK_BG }}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? "Copied diagnostics" : "Copy for AI"}
              </button>
            </div>

            {/* Zone 4: actions and log out */}
            <div className="border-t px-3 pb-2 pt-2.5" style={{ borderColor: "var(--app-border)" }}>
              <MenuSectionLabel>Actions</MenuSectionLabel>
              <div className="space-y-1.5">
                <ActionCard
                  icon={<Plug size={14} />}
                  title={accountConnected ? "Switch account" : "Connect to a broker"}
                  subtitle={
                    accountConnected
                      ? "Change the active trading profile"
                      : "Link live execution venue"
                  }
                  selected={activeIndex === 0}
                  onSelect={() => setActiveIndex(0)}
                  onClick={() => runAction(0)}
                />
                <ActionCard
                  icon={<SlidersHorizontal size={14} />}
                  title="Admin console"
                  subtitle="Operations, risk and system health"
                  selected={activeIndex === 1}
                  onSelect={() => setActiveIndex(1)}
                  onClick={() => runAction(1)}
                />
              </div>
              <div
                className="-mx-3 mt-2 border-t px-1.5 pt-2"
                style={{ borderColor: "var(--app-border)", background: MENU_HEADER_BG }}
              >
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-selected={activeIndex === 2}
                onMouseEnter={() => setActiveIndex(2)}
                onClick={() => runAction(2)}
                className="flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-[length:var(--app-fs-12)] outline-none transition-colors"
                style={
                  activeIndex === 2
                    ? {
                        background: "color-mix(in srgb, var(--app-down) 12%, transparent)",
                        color: "var(--app-down)",
                      }
                    : { color: "var(--app-meta)" }
                }
              >
                <LogOut size={14} className="shrink-0" />
                Log out
              </button>
              </div>
            </div>
          </div>
        )}
      <button
        type="button"
        disabled={busy}
        aria-pressed={killSwitch}
        onClick={() => {
          void toggleKillSwitch();
        }}
        className={`inline-flex h-[24px] shrink-0 items-center rounded-[3px] border px-2 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.06em] leading-none transition-colors disabled:cursor-wait disabled:opacity-60 ${
          killSwitch
            ? "border-[var(--app-down)] bg-[var(--app-down)] text-white hover:bg-[var(--app-down)]/80"
            : "border-[color-mix(in_srgb,var(--app-down)_35%,transparent)] bg-transparent text-[color-mix(in_srgb,var(--app-down)_72%,var(--app-text))] hover:bg-[color-mix(in_srgb,var(--app-down)_10%,transparent)]"
        }`}
        title={
          killSwitch
            ? "Click to resume new order submissions"
            : "Click to engage the emergency kill switch and block new order submissions"
        }
      >
        {busy ? "···" : killSwitch ? "Kill switch on" : "Kill switch"}
      </button>
    </div>
  );
}

export function BottomPanel() {
  const sectionRef = useRef<HTMLElement>(null);
  const connected = useAppStore((s) => s.connectedBroker);
  const liveAttached = useLiveStore((s) => s.attached);
  const livePhase = useLiveStore((s) => s.phase);
  const liveReady = useLiveStore((s) => s.ready);
  const open = useAppStore((s) => s.bottomOpen);
  const height = useAppStore((s) => s.bottomHeight);
  const setBottomHeight = useAppStore((s) => s.setBottomHeight);
  const tab = useAppStore((s) => s.bottomTab);
  const toggleBottomTab = useAppStore((s) => s.toggleBottomTab);
  const orderPanelSide = useAppStore((s) => s.orderPanelSide);
  const fallbackHeightLimit =
    typeof window === "undefined" ? 160 : Math.round(window.innerHeight / 2);
  const [heightLimit, setHeightLimit] = useState(fallbackHeightLimit);
  const hasAttachment = hasConfirmedBroker(connected, {
    attached: liveAttached,
    phase: livePhase,
    ready: liveReady,
  });

  useEffect(() => {
    if (!hasAttachment) return;
    const section = sectionRef.current;
    if (!section) return;
    const shell = section.closest<HTMLElement>("[data-app-shell]");
    const update = () => setHeightLimit(sectionHeightLimit(section));
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(shell ?? section.parentElement ?? section);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [hasAttachment]);

  if (!hasAttachment) return null;

  const renderedHeight = open ? Math.min(height, heightLimit) : TAB_H;

  return (
    <section
      ref={sectionRef}
      className="relative z-[60] flex shrink-0 flex-col border-t"
      style={{
        height: renderedHeight,
        background: "var(--maws-panel)",
        borderColor: "var(--maws-border)",
      }}
    >
      {open ? (
        <>
          <div
            className="absolute -top-1 left-0 z-10 h-2 w-full cursor-row-resize"
            onMouseDown={(e) => {
              e.preventDefault();
              const startY = e.clientY;
              const startH = height;
              const section = e.currentTarget.closest<HTMLElement>("section");
              const move = (ev: MouseEvent) => {
                const maxH = sectionHeightLimit(section);
                setBottomHeight(Math.min(maxH, Math.max(160, startH - (ev.clientY - startY))));
              };
              const up = () => {
                window.removeEventListener("mousemove", move);
                window.removeEventListener("mouseup", up);
              };
              window.addEventListener("mousemove", move);
              window.addEventListener("mouseup", up);
            }}
          />
          <div className="flex min-h-0 flex-1 pb-[32px]">
            {orderPanelSide === "left" ? <OrderPanel /> : null}
            <div className="min-h-0 min-w-0 flex-1">
              <PositionsPanel />
            </div>
            {orderPanelSide === "right" ? <OrderPanel /> : null}
          </div>
        </>
      ) : null}

      <div
        className="absolute bottom-0 left-0 right-0 box-border flex h-[32px] min-h-[32px] items-center gap-2 border-t px-2"
        style={{ borderColor: "var(--maws-border)" }}
      >
        <div className="flex min-w-0 shrink-0 items-center gap-1.5">
          {connected === "binance" ? <LiveStatusIndicator /> : null}
        </div>
        <span className="h-4 w-px shrink-0 bg-(--app-border)" aria-hidden />
        <div className="flex min-w-0 flex-1 items-center gap-3 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <div className="flex shrink-0 items-center gap-0.5">
            {PANEL_TABS.map((item) => {
              const on = isPanelTabActive(tab, open, item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => toggleBottomTab(item.id)}
                  className={`${PANEL_TAB_CLASS} ${
                    on ? "" : "text-(--app-muted) hover:text-(--app-text)"
                  }`}
                  style={
                    on
                      ? {
                          color: "color-mix(in srgb, var(--app-warn) 72%, var(--app-text))",
                          background: "color-mix(in srgb, var(--app-warn) 16%, transparent)",
                        }
                      : undefined
                  }
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          <span className="h-4 w-px shrink-0 bg-(--app-border)" aria-hidden />
          <TradingMetrics />
        </div>
        <PanelDateTime />
      </div>
    </section>
  );
}
