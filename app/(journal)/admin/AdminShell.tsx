"use client";

import Link from "next/link";
import {
  Activity,
  BarChart3,
  BookOpen,
  Cable,
  Cpu,
  History,
  LayoutDashboard,
  Network,
  Radio,
  Scale,
  Send,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  X,
  type LucideIcon,
} from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { MawsMark } from "@journal/components/maws-mark";
import { Button } from "@journal/components/ui/button";
import { HoverHint } from "@journal/components/ui/tooltip";
import { cn } from "@journal/lib/utils";
import { MAWS_JOURNAL_URL } from "@/lib/maws/journal";
import type { ConsoleView } from "./OperationsConsole";

export type AdminView = ConsoleView;

/** Sidebar label and page title for each view, so the two never disagree. */
export const ADMIN_VIEW_LABELS: Record<AdminView, string> = {
  overview: "Operations Console",
  environment: "Environment",
  system: "System health",
  submissions: "Order submissions",
  risk: "Risk state",
  binance: "Binance API",
  feeds: "Market feeds",
  manager: "Manager",
  stream: "Private stream",
  reconciliation: "Reconciliation",
  breakers: "Safety breakers",
  performance: "Performance",
  events: "Recent events",
  logs: "Terminal logs",
};

type NavItem = { id: AdminView; label: string; icon: LucideIcon };

const NAV: NavItem[] = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "environment", label: "Environment", icon: Server },
  { id: "system", label: "System health", icon: Activity },
  { id: "submissions", label: "Order submissions", icon: Send },
  { id: "risk", label: "Risk state", icon: ShieldAlert },
  { id: "binance", label: "Binance API", icon: Network },
  { id: "feeds", label: "Market feeds", icon: Radio },
];

const NAV_TRADING: NavItem[] = [
  { id: "manager", label: "Manager", icon: Cpu },
  { id: "stream", label: "Private stream", icon: Cable },
  { id: "reconciliation", label: "Reconciliation", icon: Scale },
  { id: "breakers", label: "Safety breakers", icon: ShieldCheck },
  { id: "performance", label: "Performance", icon: BarChart3 },
  { id: "events", label: "Recent events", icon: History },
  { id: "logs", label: "Terminal logs", icon: Terminal },
];

const SIDEBAR_COLLAPSED_KEY = "maws.admin.sidebar-collapsed.v1";

/** Lets the console's own filter bar open the mobile drawer. */
const NavDrawerContext = createContext<() => void>(() => {});

export function useAdminNavDrawer(): () => void {
  return useContext(NavDrawerContext);
}

/**
 * A sidebar entry with the journal's own link classes, so the active pill,
 * icon lane, label slide and hover wash are the journal's — not a copy.
 */
function NavLink({
  item,
  active,
  collapsed,
  onSelect,
}: {
  item: NavItem;
  active: boolean;
  collapsed: boolean;
  onSelect: (view: AdminView) => void;
}) {
  const Icon = item.icon;
  return (
    <HoverHint content={collapsed ? item.label : null} side="right">
      <button
        type="button"
        onClick={() => onSelect(item.id)}
        aria-current={active ? "page" : undefined}
        className={cn(
          "journal-sidebar-nav-link relative flex w-full cursor-pointer items-center gap-2.5 rounded-md py-2 text-sm transition-colors",
          active
            ? "bg-accent font-medium text-accent-foreground"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        )}
      >
        <Icon className={cn("relative h-4 w-4", active && "text-brand")} />
        <span className="journal-sidebar-label relative">{item.label}</span>
      </button>
    </HoverHint>
  );
}

/**
 * The journal's sidebar, applied to the console: same classes, geometry,
 * animation, tooltips and footer block; only the destinations are the console's.
 */
export function AdminShell({
  view,
  onSelect,
  children,
}: {
  view: AdminView;
  onSelect: (view: AdminView) => void;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [ready, setReady] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true");
    } catch {
      setCollapsed(false);
    } finally {
      setReady(true);
    }
  }, []);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(next));
      } catch {
        // The fold still works when storage is unavailable.
      }
      return next;
    });
  }, []);

  const openDrawer = useCallback(() => setDrawerOpen(true), []);

  // Capture phase so Escape closes the drawer before the page's own Escape
  // handler treats it as "back to chart".
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
        const target = event.target as HTMLElement | null;
        if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
        event.preventDefault();
        toggleCollapsed();
        return;
      }
      if (event.key === "Escape" && drawerOpen) {
        event.stopPropagation();
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [drawerOpen, toggleCollapsed]);

  const navigation = (isCollapsed: boolean, select: (next: AdminView) => void) => (
    <nav
      aria-label="Console navigation"
      className="journal-sidebar-navigation min-h-0 flex-1 space-y-0.5 overflow-x-hidden overflow-y-auto overscroll-contain p-2"
    >
      {NAV.map((item) => (
        <NavLink
          key={item.id}
          item={item}
          active={view === item.id}
          collapsed={isCollapsed}
          onSelect={select}
        />
      ))}
      <div className="!my-3 border-t" />
      {NAV_TRADING.map((item) => (
        <NavLink
          key={item.id}
          item={item}
          active={view === item.id}
          collapsed={isCollapsed}
          onSelect={select}
        />
      ))}
    </nav>
  );

  return (
    <NavDrawerContext.Provider value={openDrawer}>
      <div className="min-h-dvh lg:flex">
        <aside
          className="journal-desktop-sidebar sticky top-0 hidden h-dvh shrink-0 flex-col border-r bg-card/50 lg:flex"
          data-collapsed={collapsed}
          data-ready={ready}
        >
          <div className="journal-sidebar-header relative flex h-14 shrink-0 items-center border-b">
            <button
              type="button"
              onClick={toggleCollapsed}
              className="journal-sidebar-home flex h-full min-w-0 cursor-pointer items-center gap-2.5"
              aria-expanded={!collapsed}
              aria-keyshortcuts="Meta+B Control+B"
              title={`${collapsed ? "Expand" : "Collapse"} sidebar (⌘B)`}
            >
              <MawsMark className="h-[18px] w-5 shrink-0" />
              <span className="journal-sidebar-brand-label text-sm font-semibold tracking-tight">
                Operations
              </span>
            </button>
          </div>
          {navigation(collapsed, onSelect)}
          <div className="journal-sidebar-privacy border-t p-3">
            <div className="w-full space-y-1">
              <Button
                asChild
                variant="outline"
                size="sm"
                className={collapsed ? "h-9 w-9 rounded-lg p-0" : "w-full justify-start gap-2"}
                title="Open the Trade Journal"
              >
                <Link href={MAWS_JOURNAL_URL}>
                  <BookOpen />
                  {!collapsed && "Trade journal"}
                </Link>
              </Button>
            </div>
          </div>
        </aside>

        <main className="journal-main min-w-0 flex-1">{children}</main>
      </div>

      {drawerOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div
            className="journal-nav-overlay absolute inset-0 bg-black/55 backdrop-blur-sm"
            data-state="open"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <aside
            className="journal-nav-drawer absolute inset-y-0 left-0 flex w-[min(288px,calc(100vw-40px))] flex-col border-r bg-card shadow-2xl"
            data-state="open"
            aria-label="Console navigation"
          >
            <div className="flex h-14 shrink-0 items-center gap-2.5 border-b px-4">
              <MawsMark className="h-[18px] w-5" />
              <span className="text-sm font-semibold tracking-tight">Operations</span>
              <Button
                variant="ghost"
                size="icon"
                className="ml-auto h-8 w-8"
                aria-label="Close navigation"
                onClick={() => setDrawerOpen(false)}
              >
                <X />
              </Button>
            </div>
            {navigation(false, (next) => {
              onSelect(next);
              setDrawerOpen(false);
            })}
          </aside>
        </div>
      )}
    </NavDrawerContext.Provider>
  );
}
