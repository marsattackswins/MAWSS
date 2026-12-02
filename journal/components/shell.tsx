"use client";

import Link, { useLinkStatus } from "next/link";
import { useEffect, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { FILTER_KEYS } from "@journal/core";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  BarChart3,
  BookOpen,
  BookText,
  CalendarDays,
  Import,
  LayoutDashboard,
  ListOrdered,
  NotebookPen,
  Settings,
  ShieldCheck,
  Wallet,
  Menu,
  X,
} from "lucide-react";
import { cn } from "@journal/lib/utils";
import { JOURNAL_BASE, withBasePath } from "@journal/lib/base-path";
import { MawsMark } from "./maws-mark";
import { PrivacyToggle } from "./privacy";
import { PageTransition } from "./page-transition";
import { Button } from "./ui/button";
import { HoverHint } from "./ui/tooltip";

const NAV = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/calendar", label: "Calendar", icon: CalendarDays },
  { href: "/journal", label: "Daily journal", icon: NotebookPen },
  { href: "/trades", label: "Trades", icon: ListOrdered },
  { href: "/reports", label: "Reports", icon: BarChart3 },
  { href: "/notebook", label: "Notebook", icon: BookText },
  { href: "/playbooks", label: "Playbooks", icon: BookOpen },
] as const;

const NAV_SETUP = [
  { href: "/import", label: "Import", icon: Import },
  { href: "/accounts", label: "Accounts", icon: Wallet },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

const SIDEBAR_COLLAPSED_KEY = "journal-sidebar-collapsed-v1";

/** Read-only page endpoints warmed alongside the dev routes (see the effect in Shell). */
const DEV_WARM_ENDPOINTS = [
  "/api/notes",
  "/api/playbooks",
  "/api/accounts",
  "/api/settings",
  "/api/import",
  "/api/brokers",
  "/api/stats",
  "/api/journal",
  "/api/analysis",
] as const;

function persistSidebarCollapsed(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(value));
  } catch {
    // The interaction still works when storage is unavailable.
  }
}

function NavLink({
  href,
  label,
  icon: Icon,
  active,
  collapsed = false,
}: {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  active: boolean;
  collapsed?: boolean;
}) {
  // Belt and braces for a fresh dev server: hover or focus a tab and its compile
  // starts before the click. Next does no prefetching at all in development.
  const router = useRouter();
  const warm = () => {
    if (process.env.NODE_ENV === "development") router.prefetch(href);
  };
  return (
    <HoverHint content={collapsed ? label : null} side="right">
      <Link
        href={href}
        onMouseEnter={warm}
        onFocus={warm}
        aria-current={active ? "page" : undefined}
        className={cn(
          "journal-sidebar-nav-link relative flex items-center gap-2.5 rounded-md py-2 text-sm transition-colors",
          active
            ? "bg-accent font-medium text-accent-foreground"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        )}
      >
        <NavLinkContents label={label} icon={Icon} active={active} />
      </Link>
    </HoverHint>
  );
}

/**
 * Rendered inside <Link> so useLinkStatus() can report this link's in-flight
 * navigation. The route only commits (and usePathname changes) once its payload
 * and code have arrived, so the clicked tab marks itself immediately instead of
 * looking unresponsive for the length of that load.
 */
function NavLinkContents({
  label,
  icon: Icon,
  active,
}: {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  active: boolean;
}) {
  const { pending } = useLinkStatus();
  return (
    <>
      {pending && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-md bg-accent"
        />
      )}
      <Icon
        className={cn(
          "relative h-4 w-4",
          (active || pending) && "text-brand",
          pending && "animate-pulse",
        )}
      />
      <span className={cn("journal-sidebar-label relative", pending && "text-foreground")}>
        {label}
      </span>
    </>
  );
}

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarReady, setSidebarReady] = useState(false);
  useEffect(() => setMenuOpen(false), [pathname]);
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 1024px)");
    const closeOnDesktop = () => {
      if (desktop.matches) setMenuOpen(false);
    };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);
  useEffect(() => {
    const read = () => {
      try {
        setSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true");
      } catch {
        setSidebarCollapsed(false);
      } finally {
        setSidebarReady(true);
      }
    };
    read();
    const sync = (event: StorageEvent) => {
      if (event.key === SIDEBAR_COLLAPSED_KEY || event.key === null) read();
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "b") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      event.preventDefault();
      toggleSidebar();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  // Development only: Next switches link prefetching off outside production, so
  // the first click on a tab waits for the dev server to compile that route
  // (seconds, and it looks like the click was ignored). Warm every tab and its
  // read endpoints at once, right after the first paint, so no tab is left cold
  // - warming them one at a time leaves the last tabs cold exactly when people
  // click them. Production builds drop this whole effect.
  useEffect(() => {
    if (process.env.NODE_ENV !== "development") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      for (const { href } of [...NAV, ...NAV_SETUP]) router.prefetch(withBasePath(href));
      // The console's entry is in this sidebar's footer too.
      router.prefetch("/admin");
      // Each page also fetches data on mount; compiling those handlers in the
      // background avoids a second stall once the page itself has landed.
      for (const endpoint of DEV_WARM_ENDPOINTS)
        fetch(withBasePath(endpoint), { cache: "no-store" }).catch(() => {});
    }, 50);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [router]);
  function toggleSidebar() {
    setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      persistSidebarCollapsed(next);
      return next;
    });
  }
  const filterQuery = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    const value = search.get(key);
    if (value) filterQuery.set(key, value);
  }
  if (search.get("range")) filterQuery.set("range", search.get("range")!);
  const navigation = (collapsed = false) => (
    <nav
      aria-label="Journal navigation"
      className="journal-sidebar-navigation min-h-0 flex-1 space-y-0.5 overflow-x-hidden overflow-y-auto overscroll-contain p-2"
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("a")) setMenuOpen(false);
      }}
    >
      {NAV.map(({ href, label, icon }) => (
        <NavLink
          key={href}
          href={withBasePath(filterQuery.size ? `${href}?${filterQuery}` : href)}
          label={label}
          icon={icon}
          collapsed={collapsed}
          active={href === "/" ? pathname === JOURNAL_BASE : pathname.startsWith(withBasePath(href))}
        />
      ))}
      <div className="!my-3 border-t" />
      {NAV_SETUP.map(({ href, label, icon }) => (
        <NavLink
          key={href}
          href={withBasePath(filterQuery.size ? `${href}?${filterQuery}` : href)}
          label={label}
          icon={icon}
          collapsed={collapsed}
          active={pathname.startsWith(withBasePath(href))}
        />
      ))}
    </nav>
  );
  return (
    <div className="journal-shell min-h-dvh lg:flex">
      <header className="journal-mobile-header sticky top-0 z-30 flex h-14 items-center gap-2 border-b bg-background/95 px-3 backdrop-blur lg:hidden">
        <DialogPrimitive.Root open={menuOpen} onOpenChange={setMenuOpen}>
          <DialogPrimitive.Trigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 shrink-0"
              aria-label="Open navigation"
            >
              <Menu />
            </Button>
          </DialogPrimitive.Trigger>
          <DialogPrimitive.Portal>
            <DialogPrimitive.Overlay className="journal-nav-overlay fixed inset-0 z-40 bg-black/55 backdrop-blur-sm" />
            <DialogPrimitive.Content
              className="journal-nav-drawer fixed inset-y-0 left-0 z-50 flex w-[min(288px,calc(100vw-40px))] flex-col border-r bg-card shadow-2xl"
              aria-describedby={undefined}
            >
              <div className="flex h-14 shrink-0 items-center gap-2.5 border-b px-4">
                <MawsMark className="h-[18px] w-5" />
                <DialogPrimitive.Title className="text-sm font-semibold">
                  Trade Journal
                </DialogPrimitive.Title>
                <DialogPrimitive.Close asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="ml-auto h-8 w-8"
                    aria-label="Close navigation"
                  >
                    <X />
                  </Button>
                </DialogPrimitive.Close>
              </div>
              {navigation()}
              <div className="border-t p-3">
                <PrivacyToggle />
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className="mt-1 w-full justify-start gap-2"
                  title="Open the Operations Console"
                >
                  <Link href="/admin" onClick={() => setMenuOpen(false)}>
                    <ShieldCheck />
                    Admin console
                  </Link>
                </Button>
              </div>
          </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
        <Link
          href={JOURNAL_BASE}
          className="mr-auto flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight"
        >
          <MawsMark className="hidden h-4 w-[18px] shrink-0 min-[380px]:block" />
          <span className="truncate">Trade Journal</span>
        </Link>
        <PrivacyToggle compact />
      </header>
      <aside
        className="journal-desktop-sidebar sticky top-0 hidden h-dvh shrink-0 flex-col border-r bg-card/50 lg:flex"
        data-collapsed={sidebarCollapsed}
        data-ready={sidebarReady}
      >
        <div className="journal-sidebar-header relative flex h-14 shrink-0 items-center border-b">
          {/* The brand row doubles as the fold/unfold control for the sidebar. */}
          <button
            type="button"
            onClick={toggleSidebar}
            className="journal-sidebar-home flex h-full min-w-0 cursor-pointer items-center gap-2.5"
            aria-expanded={!sidebarCollapsed}
            aria-keyshortcuts="Meta+B Control+B"
            title={`${sidebarCollapsed ? "Expand" : "Collapse"} sidebar (⌘B)`}
          >
            <MawsMark className="h-[18px] w-5 shrink-0" />
            <span className="journal-sidebar-brand-label text-sm font-semibold tracking-tight">
              Trade Journal
            </span>
          </button>
        </div>
        {navigation(sidebarCollapsed)}
        <div className="journal-sidebar-privacy border-t p-3">
          <div className="w-full space-y-1">
            <PrivacyToggle iconOnly={sidebarCollapsed} />
            {/* The console is the other half of this app; keep it one press
                away from the journal, under the privacy switch. */}
            <Button
              asChild
              variant="outline"
              size="sm"
              className={sidebarCollapsed ? "h-9 w-9 rounded-lg p-0" : "w-full justify-start gap-2"}
              title="Open the Operations Console"
            >
              <Link href="/admin">
                <ShieldCheck />
                {!sidebarCollapsed && "Admin console"}
              </Link>
            </Button>
          </div>
        </div>
      </aside>
      <PageTransition>{children}</PageTransition>
    </div>
  );
}
