"use client";

import { formatTicker } from "@/lib/maws/universe";
import { fetchNews, formatNewsAge, type NewsItem } from "@/lib/news";
import { useActivePane, useAppStore } from "@/lib/store";
import { ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { PanelEmpty, PanelFailed, PanelWaiting } from "@/components/ui/panel-states";

type NewsTab = "asset" | "all";

const TABS: { id: NewsTab; label: string }[] = [
  { id: "asset", label: "Asset specific news" },
  { id: "all", label: "All news" },
];

function NewsRow({ item, now }: { item: NewsItem; now: number }) {
  const open = Boolean(item.url);
  return (
    <button
      type="button"
      disabled={!open}
      onClick={() => {
        if (!item.url) return;
        window.open(item.url, "_blank", "noopener,noreferrer");
      }}
      className={`block w-full rounded-[4px] border border-[var(--maws-border)] bg-[var(--maws-panel)] px-3 py-2 text-left transition-colors ${
        open
          ? "cursor-pointer hover:border-(--app-border) hover:bg-[var(--maws-elevated)]"
          : "cursor-default opacity-80"
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-[length:var(--app-fs-11)] uppercase tracking-wide text-(--app-muted)">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">
            {item.source}
            {item.category ? ` · ${item.category}` : ""}
          </span>
          {open ? (
            <ExternalLink size={10} className="shrink-0 text-(--app-accent)" aria-hidden />
          ) : null}
        </span>
        <span className="shrink-0 normal-case tracking-normal">{formatNewsAge(item.at, now)}</span>
      </div>
      <div className="mt-1 text-[length:var(--app-fs-13)] leading-[var(--app-lh-18)] font-medium text-(--app-text)">
        {item.headline}
      </div>
      {item.summary ? (
        <div className="mt-1 line-clamp-2 text-[length:var(--app-fs-11)] leading-[var(--app-lh-15)] text-(--app-muted)">
          {item.summary}
        </div>
      ) : null}
    </button>
  );
}

export function NewsPanel() {
  const pane = useActivePane();
  const latestNews = useAppStore((s) => s.chartSettings.latestNews);
  const [tab, setTab] = useState<NewsTab>("asset");
  const [items, setItems] = useState<NewsItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  /** Last published-at we notified about — 0 until the first notification fires. */
  const lastSeenRef = useRef(0);

  useEffect(() => {
    if (useAppStore.getState().chartSettings.newsNotification === true && typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission().catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!latestNews) return;
    const ac = new AbortController();
    setLoading(true);
    const req =
      tab === "asset"
        ? fetchNews({ symbol: pane.symbol }, ac.signal)
        : fetchNews({ category: "all" }, ac.signal);
    void req.then((result) => {
      if (ac.signal.aborted) return;
      // News notification: fire a browser notification for the newest headline
      // when the panel reloads and it is newer than what was last shown.
      const newest = result.items[0];
      if (
        useAppStore.getState().chartSettings.newsNotification === true &&
        newest &&
        newest.at > lastSeenRef.current
      ) {
        lastSeenRef.current = newest.at;
        try {
          if (typeof Notification !== "undefined" && Notification.permission === "granted") {
            new Notification(formatTicker(pane.symbol), {
              body: newest.headline,
              tag: `maws-news-${newest.id}`,
            });
          }
        } catch {
          /* notifications unavailable */
        }
      }
      setItems(result.items);
      setError(result.error ?? null);
      setLoading(false);
    });
    return () => {
      ac.abort();
    };
  }, [tab, pane.symbol, latestNews, reloadToken]);

  if (!latestNews) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-[length:var(--app-fs-13)] text-(--app-muted)">
        Latest news is hidden in Settings → Events
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-(--app-border) px-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[length:var(--app-fs-13)] font-semibold text-(--app-text)">News</span>
          <span className="truncate text-[length:var(--app-fs-11)] uppercase tracking-wide text-(--app-meta)">
            Finnhub
            {tab === "asset" ? ` · ${formatTicker(pane.symbol)}` : ""}
          </span>
          <button
            type="button"
            title="Reload news"
            className="flex h-5 items-center gap-1 rounded px-1 text-[length:var(--app-fs-11)] text-(--app-meta) hover:bg-(--app-hover) hover:text-(--app-text)"
            onClick={() => setReloadToken((n) => n + 1)}
          >
            <RefreshCw size={10} />
            Reload
          </button>
        </div>
      </div>

      <div className="flex shrink-0 gap-1 border-b border-(--app-border) px-2 py-2">
        {TABS.map((t) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`h-6 rounded px-2 text-[length:var(--app-fs-11)] ${
                active
                  ? "bg-[var(--maws-elevated)] text-(--app-text)"
                  : "text-(--app-muted) hover:bg-[var(--maws-elevated)] hover:text-(--app-text)"
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {error && items.length > 0 ? (
        <div className="shrink-0 border-b border-(--app-border) px-2 py-2 text-[length:var(--app-fs-11)] text-(--app-muted)">
          {error}
          {error.includes("FINNHUB_API_KEY")
            ? " — add it to .env.local and restart the dev server."
            : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 py-2">
        {loading && items.length === 0 ? (
          <PanelWaiting label="Loading headlines" variant="cards" rows={4} rowHeight={62} />
        ) : null}
        {!loading && items.length === 0 ? (
          error ? (
            <PanelFailed
              text="Headlines could not be loaded."
              detail={error.includes("FINNHUB_API_KEY") ? "Add FINNHUB_API_KEY to .env.local, then restart the dev server." : error}
              onRetry={() => setReloadToken((n) => n + 1)}
            />
          ) : (
            <PanelEmpty
              text="No headlines for this feed right now."
              hint="Try the other tab, or reload in a moment."
            />
          )
        ) : null}
        <div className="flex flex-col gap-2">
          {items.map((item) => (
            <NewsRow key={item.id} item={item} now={now} />
          ))}
        </div>
      </div>
    </div>
  );
}
