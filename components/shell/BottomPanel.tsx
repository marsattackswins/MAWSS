"use client";

import { PositionsPanel, TradingMetrics } from "@/components/trading/PositionsPanel";
import { liveApi } from "@/lib/live/api";
import { disconnectLiveBroker, profileLabel, profilePhaseLabel } from "@/lib/live/bridge";
import { useLiveStore } from "@/lib/live/store";
import type { LiveProfileId, LiveProfilePhase } from "@/lib/live/types";
import type { BrokerId } from "@/lib/brokers";
import { useAppStore } from "@/lib/store";
import { timezoneIana } from "@/lib/timezone";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronRight, LogOut, Plug, SlidersHorizontal } from "lucide-react";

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
  "relative box-border flex h-[24px] min-h-[24px] shrink-0 appearance-none items-center justify-center whitespace-nowrap rounded-[3px] bg-transparent px-2 py-0 text-[10px] font-semibold uppercase leading-none tracking-[0.06em] outline-none transition-colors focus:outline-none focus-visible:ring-0";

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
      className="ml-1 shrink-0 whitespace-nowrap pl-2 pr-1 text-[11px] text-(--app-meta)"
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
  return (live.phase === "ready" && live.ready) || live.phase === "switching";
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
    <div className="px-0.5 pb-1.5 text-[9px] font-semibold uppercase tracking-[0.12em] text-(--app-faint)">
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
    <div className="flex items-baseline justify-between gap-1.5 text-[11px] leading-[16px]">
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
        <span className="block truncate text-[12px] font-medium leading-[16px] text-(--app-text)">
          {title}
        </span>
        <span className="block truncate text-[10px] leading-[14px] text-(--app-meta)">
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
      className="inline-flex h-[24px] items-center gap-1.5 rounded-[4px] border pl-1 pr-1 text-[10px] outline-none transition-colors hover:brightness-110 focus-visible:ring-1 focus-visible:ring-(--app-accent)"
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
        className="inline-flex items-center gap-1.5 rounded-[3px] border px-1.5 py-[3px] text-[10px] font-semibold uppercase leading-none tracking-[0.06em]"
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
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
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

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <div className="relative" ref={menuRef}>
        <AccountBadge
          envName={envName}
          envTone={envTone}
          detail={detail}
          open={menuOpen}
          onToggle={() => setMenuOpen((v) => !v)}
        />
        {menuOpen && (
          <div
            ref={menuPanelRef}
            tabIndex={-1}
            className="absolute bottom-full left-0 z-50 mb-1.5 w-[284px] overflow-hidden rounded-[12px] border shadow-(--app-shadow-menu) outline-none"
            role="menu"
            aria-label="Account menu"
            style={{ borderColor: "var(--app-border)", background: "var(--app-menu)" }}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={onMenuKeyDown}
          >
            {/* Zone 1: environment header */}
            <div
              className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5"
              style={{ borderColor: "var(--app-border)", background: MENU_HEADER_BG }}
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: toneColor(envTone) }}
                />
                <span className="truncate text-[13px] font-semibold text-(--app-text)">
                  {envName}
                </span>
              </span>
              <span
                className="shrink-0 rounded-[5px] border px-1.5 py-[3px] text-[9px] font-semibold uppercase leading-none tracking-[0.08em]"
                style={{
                  color: toneColor(envTone),
                  borderColor: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 32%, transparent)`,
                  background: `color-mix(in srgb, ${TONE_TOKEN[envTone]} 8%, transparent)`,
                }}
              >
                {profilePhaseLabel(livePhase)}
              </span>
            </div>

            {/* Zone 2: status block */}
            <div className="px-3 pb-3 pt-3">
              <div
                className="min-w-0 space-y-1 rounded-[8px] border px-2.5 py-2"
                style={{ borderColor: "var(--app-border)", background: MENU_BLOCK_BG }}
              >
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
              </div>
              {frozen && frozenReason ? (
                <div className="pt-2 text-[10px] leading-4 text-(--app-meta)">{frozenReason}</div>
              ) : null}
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
                className="flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-[12px] outline-none transition-colors"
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
      </div>
      <button
        type="button"
        disabled={busy}
        aria-pressed={killSwitch}
        onClick={() => {
          void toggleKillSwitch();
        }}
        className={`inline-flex h-[24px] shrink-0 items-center rounded-[3px] border px-2 text-[10px] font-semibold uppercase tracking-[0.06em] leading-none transition-colors disabled:cursor-wait disabled:opacity-60 ${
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
          <div className="min-h-0 flex-1 pb-[32px]">
            <PositionsPanel />
          </div>
        </>
      ) : null}

      <div
        className="absolute bottom-0 left-0 right-0 box-border flex h-[32px] min-h-[32px] items-center gap-2 border-t px-2"
        style={{ borderColor: "var(--maws-border)" }}
      >
        <div className="flex min-w-0 shrink-0 items-center gap-2">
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
