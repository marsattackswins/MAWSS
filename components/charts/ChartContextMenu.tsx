"use client";

import { getChart } from "@/lib/chart-registry";
import { formatPrice } from "@/lib/maws/feed";
import { useLiveStore } from "@/lib/live/store";
import { useAppStore } from "@/lib/store";
import { getTemplates, applyTemplate, saveTemplate } from "@/lib/vela-templates";
import { newClientOrderId, submitOrderFromUi } from "@/lib/trading/ui-orders";
import { useCanTrade } from "@/lib/trading/can-trade";
import { resolveOrderQty, formatMarginLabel } from "@/lib/trading/symbol-settings";
import { TV } from "@/lib/theme";
import {
  AlarmClock,
  ChevronRight,
  ClipboardPaste,
  Copy,
  EyeOff,
  Lock,
  RotateCcw,
  Settings,
  Table2,
} from "lucide-react";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

function Item({
  label,
  shortcut,
  icon,
  onClick,
  trailing,
  disabled,
  title,
}: {
  label: string;
  shortcut?: string;
  icon?: ReactNode;
  onClick?: () => void;
  trailing?: ReactNode;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button type="button" className="ctx-item" disabled={disabled} onClick={onClick} title={title}>
      <span className="ctx-ico">{icon ?? null}</span>
      <span className="ctx-body">
        <span className="ctx-label">{label}</span>
        {shortcut ? <span className="ctx-shortcut">{shortcut}</span> : null}
      </span>
      {trailing ? <span className="ctx-trail">{trailing}</span> : null}
    </button>
  );
}

function SellIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
      <path d="M3 5.5 7 10l4-4.5" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function BuyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
      <path d="M3 8.5 7 4l4 4.5" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

export function ChartContextMenu() {
  const menu = useAppStore((s) => s.contextMenu);
  const orderSubmitting = useLiveStore((s) => s.orderSubmitting);
  const gate = useCanTrade();
  const syncBlocked = gate.fast && !gate.canTrade;
  const orderBlocked = orderSubmitting || syncBlocked;
  const blockedTitle = syncBlocked ? `Syncing... ${gate.reason ?? "connecting"}` : undefined;
  const setContextMenu = useAppStore((s) => s.setContextMenu);
  const setRightDock = useAppStore((s) => s.setRightDock);
  const addAlert = useAppStore((s) => s.addAlert);
  const setClipboardPrice = useAppStore((s) => s.setClipboardPrice);
  const clipboardPrice = useAppStore((s) => s.clipboardPrice);
  const addDrawing = useAppStore((s) => s.addDrawing);
  const clearDrawings = useAppStore((s) => s.clearDrawings);
  const clearIndicators = useAppStore((s) => s.clearIndicators);
  const drawingsHidden = useAppStore((s) => s.drawingsHidden);
  const setDrawingsHidden = useAppStore((s) => s.setDrawingsHidden);
  const indicatorsHidden = useAppStore((s) => s.indicatorsHidden);
  const setIndicatorsHidden = useAppStore((s) => s.setIndicatorsHidden);
  const setRange = useAppStore((s) => s.setRange);
  const vertCursorLocked = useAppStore((s) => s.vertCursorLocked);
  const setVertCursorLocked = useAppStore((s) => s.setVertCursorLocked);
  const setLockedCursorTime = useAppStore((s) => s.setLockedCursorTime);
  const [tplOpen, setTplOpen] = useState(false);
  const pane = useAppStore((s) =>
    menu ? s.panes.find((p) => p.id === menu.paneId) : undefined,
  );

  useEffect(() => {
    if (!menu) return;
    const close = () => setContextMenu(null);
    const timer = window.setTimeout(() => {
      window.addEventListener("mousedown", close);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", close);
    };
  }, [menu, setContextMenu]);

  useEffect(() => {
    setTplOpen(false);
  }, [menu]);

  if (!menu || !pane) return null;

  const close = () => setContextMenu(null);
  const price = menu.price;
  const priceLabel = formatPrice(pane.symbol, price);
  const drawings = pane.drawings.length;
  const indicators = pane.studies.length;

  const resetChart = () => {
    getChart(pane.id)?.vela.setVisibleRangePreset("ALL");
    try {
      getChart(pane.id)?.vela.renderer.set("autoScale", true);
    } catch {
      /* ignore */
    }
    setRange("All");
  };

  const pastePrice = async () => {
    let value = clipboardPrice;
    try {
      const text = await navigator.clipboard.readText();
      const n = Number(text.replace(/,/g, ""));
      if (Number.isFinite(n) && n > 0) value = n;
    } catch {
      /* stored */
    }
    if (value == null) return;
    const t = menu.time ?? Math.floor(Date.now() / 1000);
    addDrawing(pane.id, {
      id: Math.random().toString(36).slice(2, 10),
      tool: "hray",
      points: [{ time: t, price: value }],
      color: TV.blue,
    });
  };

  const addOrderAlert = (side: "above" | "below") => {
    addAlert({ symbol: pane.symbol, price, side, enabled: true });
    setRightDock("alerts");
  };

  const marginLabel = formatMarginLabel(pane.symbol);
  const place = (side: "buy" | "sell", type: "limit" | "stop") => {
    if (orderBlocked) return;
    submitOrderFromUi({
      symbol: pane.symbol,
      side,
      type,
      price,
      qty: resolveOrderQty(pane.symbol, price),
      clientOrderId: newClientOrderId(),
    });
  };

  const style: CSSProperties = {
    left: Math.min(menu.x, window.innerWidth - 316),
    top: Math.min(menu.y, window.innerHeight - 520),
  };

  return (
    <div
      className="ctx-menu"
      style={style}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <Item
        icon={<RotateCcw size={15} />}
        label="Reset chart view"
        shortcut="Alt + R"
        onClick={() => {
          resetChart();
          close();
        }}
      />
      <div className="ctx-sep" />
      <Item
        icon={<ClipboardPaste size={15} />}
        label="Paste"
        shortcut="Ctrl + V"
        onClick={() => {
          void pastePrice();
          close();
        }}
      />
      <Item
        icon={<Copy size={15} />}
        label={`Copy price ${priceLabel}`}
        onClick={() => {
          setClipboardPrice(price);
          void navigator.clipboard.writeText(String(price));
          close();
        }}
      />
      <Item
        icon={<AlarmClock size={15} />}
        label={`Add alert on ${pane.symbol} at ${priceLabel}…`}
        shortcut="Alt + A"
        onClick={() => {
          addOrderAlert("above");
          close();
        }}
      />
      <Item
        icon={<SellIcon />}
        label={syncBlocked ? `Syncing... (${blockedTitle})` : `Sell ${marginLabel} ${pane.symbol} @ ${priceLabel} stop`}
        shortcut="Alt + Shift + S"
        disabled={orderBlocked}
        title={blockedTitle}
        onClick={() => {
          place("sell", "stop");
          close();
        }}
      />
      <Item
        icon={<BuyIcon />}
        label={syncBlocked ? `Syncing... (${blockedTitle})` : `Buy ${marginLabel} ${pane.symbol} @ ${priceLabel} limit`}
        disabled={orderBlocked}
        title={blockedTitle}
        onClick={() => {
          place("buy", "limit");
          close();
        }}
      />
      <Item
        icon={<AlarmClock size={15} />}
        label={syncBlocked ? `Syncing... (${blockedTitle})` : `Add order on ${pane.symbol} at ${priceLabel}…`}
        shortcut="Shift + T"
        disabled={orderBlocked}
        title={blockedTitle}
        onClick={() => {
          place("buy", "limit");
          close();
        }}
      />
      <div className="ctx-sep" />
      <Item
        icon={<Lock size={15} />}
        label="Lock vertical cursor line by time"
        onClick={() => {
          const next = !vertCursorLocked;
          setVertCursorLocked(next);
          setLockedCursorTime(next ? menu.time : null);
          close();
        }}
      />
      <div className="ctx-sep" />
      <div className="ctx-split">
        <button
          type="button"
          className="ctx-item ctx-item-half"
          onClick={() => {
            setRightDock("strategy");
            close();
          }}
        >
          <span className="ctx-ico">
            <Table2 size={15} />
          </span>
          <span className="ctx-body">
            <span className="ctx-label">Table view</span>
          </span>
        </button>
        <button
          type="button"
          className="ctx-item ctx-item-half"
          onClick={() => {
            setRightDock("objects");
            close();
          }}
        >
          <span className="ctx-body">
            <span className="ctx-label">Object tree</span>
          </span>
        </button>
      </div>
      <div className="relative">
        <Item
          label="Chart template"
          trailing={<ChevronRight size={14} />}
          onClick={() => setTplOpen(!tplOpen)}
        />
        {tplOpen && (
          <div className="ctx-sub">
            {getTemplates().length === 0 && (
              <button type="button" className="ctx-item" disabled>
                <span className="ctx-body">
                  <span className="ctx-label" style={{ opacity: 0.5 }}>
                    No chart templates yet
                  </span>
                </span>
              </button>
            )}
            {getTemplates().map((t) => (
              <button
                key={t.id}
                type="button"
                className="ctx-item"
                onClick={() => {
                  if (!applyTemplate(t.id)) {
                    window.alert("Could not apply the chart template. Make sure a chart is open.");
                    return;
                  }
                  close();
                }}
              >
                <span className="ctx-body">
                  <span className="ctx-label">{t.name}</span>
                </span>
              </button>
            ))}
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                const name = window.prompt("Chart template name", "My template");
                if (name?.trim() && !saveTemplate(name.trim())) {
                  window.alert("Could not save the chart template. Make sure a chart is open and browser storage is available.");
                  return;
                }
                close();
              }}
            >
              <span className="ctx-body">
                <span className="ctx-label">Save current…</span>
              </span>
            </button>
          </div>
        )}
      </div>
      <div className="ctx-sep" />
      <Item
        icon={<EyeOff size={15} />}
        label={drawingsHidden ? "Show drawings" : "Hide drawings"}
        onClick={() => {
          setDrawingsHidden(!drawingsHidden);
          close();
        }}
      />
      <Item
        icon={<EyeOff size={15} />}
        label={indicatorsHidden ? "Show indicators" : "Hide indicators"}
        onClick={() => {
          setIndicatorsHidden(!indicatorsHidden);
          close();
        }}
      />
      <div className="ctx-sep" />
      <Item
        label={`Remove ${drawings} drawings`}
        onClick={() => {
          clearDrawings(pane.id);
          close();
        }}
      />
      <Item
        label={`Remove ${indicators} indicators`}
        onClick={() => {
          clearIndicators(pane.id);
          close();
        }}
      />
      <div className="ctx-sep" />
      <Item
        icon={<Settings size={15} />}
        label="Settings…"
        onClick={() => {
          // One settings system: the pane's Vela chart-settings dialog.
          (getChart(pane.id)?.renderer as unknown as { openSettings?: (s?: string) => void }).openSettings?.();
          close();
        }}
      />
    </div>
  );
}
