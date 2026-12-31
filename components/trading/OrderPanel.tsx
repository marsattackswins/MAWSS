"use client";

import { ProfileConnectMenu } from "@/components/trading/ProfileConnectMenu";
import { profileLabel } from "@/lib/live/bridge";
import { useLiveStore } from "@/lib/live/store";
import { formatPrice, mawsFeed } from "@/lib/maws/feed";
import { formatTicker, getSymbol } from "@/lib/maws/universe";
import { useAppStore } from "@/lib/store";
import { dispatchClosePosition, tradingHaltReason } from "@/lib/trading/dispatch";
import { formatNum, formatSignedNum, formatSignedUsd } from "@/lib/trading/format";
import {
  qtyStepFor,
  quantizeQtyToStep,
  resolveSymbolTrading,
  topbarSeedMargin,
} from "@/lib/trading/symbol-settings";
import { newClientOrderId, submitOrderFromUi, type UiOrderInput } from "@/lib/trading/ui-orders";
import { useQuote } from "@/lib/use-quotes";
import { AlertTriangle, ChevronDown, PanelLeft, PanelRight } from "lucide-react";
import { useEffect, useState } from "react";

type OrderType = UiOrderInput["type"];
const LEVERAGE_PRESETS = [10, 20, 30, 50, 100] as const;
const MARGIN_SLIDER_TICKS = [0, 25, 50, 75, 100] as const;
const ORDER_TYPES: ReadonlyArray<{ id: OrderType; label: string }> = [
  { id: "market", label: "Market" },
  { id: "limit", label: "Limit" },
  { id: "stop", label: "Stop" },
];

/**
 * Pro-style left-side order ticket docked inside the bottom trading drawer:
 * broker account selector, margin mode & leverage, order type tabs, price/margin
 * inputs with percentage slider, order summary details, active position strip,
 * and Buy/Long & Sell/Short execution buttons.
 */
export function OrderPanel() {
  const activePane = useAppStore(
    (s) => s.panes.find((p) => p.id === s.activePaneId) ?? s.panes[0],
  );
  const symbol = activePane?.symbol ?? "BTCUSDT";
  const timeframe = activePane?.timeframe ?? "1D";
  const symbolInfo = getSymbol(symbol);

  const connectedBroker = useAppStore((s) => s.connectedBroker);
  const orderPanelSide = useAppStore((s) => s.orderPanelSide);
  const toggleOrderPanelSide = useAppStore((s) => s.toggleOrderPanelSide);
  const savedTrading = useAppStore((s) => s.symbolTrading[symbol]);
  const defaultLeverage = useAppStore((s) => s.chartSettings.defaultLeverage);
  const patchSymbolTrading = useAppStore((s) => s.patchSymbolTrading);

  const liveProfileId = useLiveStore((s) => s.profileId);
  const livePhase = useLiveStore((s) => s.phase);
  const liveReady = useLiveStore((s) => s.ready);
  const account = useLiveStore((s) => s.account);
  const positions = useLiveStore((s) => s.positions);
  const orders = useLiveStore((s) => s.orders);
  const orderSubmitting = useLiveStore((s) => s.orderSubmitting);
  const riskCaps = useLiveStore((s) => s.riskCaps);

  const activePosition = positions.find((p) => p.symbol === symbol) ?? null;
  const openOrdersCount = orders.filter((o) => o.symbol === symbol).length;

  const quote = useQuote(symbol);
  const [feedLive, setFeedLive] = useState(
    () => mawsFeed.getKlineStatus(symbol, timeframe) === "live",
  );
  useEffect(() => {
    setFeedLive(mawsFeed.getKlineStatus(symbol, timeframe) === "live");
    const id = window.setInterval(() => {
      setFeedLive(mawsFeed.getKlineStatus(symbol, timeframe) === "live");
    }, 1_000);
    return () => window.clearInterval(id);
  }, [symbol, timeframe]);

  const effectiveTrading = resolveSymbolTrading(symbol);
  const leverage = savedTrading?.leverage ?? defaultLeverage ?? effectiveTrading.leverage;

  const [orderType, setOrderType] = useState<OrderType>(effectiveTrading.defaultOrderType);
  const [marginInput, setMarginInput] = useState<string>(() =>
    String(topbarSeedMargin(symbol)),
  );
  const [priceInput, setPriceInput] = useState<string>("");
  const [trackedSymbol, setTrackedSymbol] = useState(symbol);

  if (symbol !== trackedSymbol) {
    setTrackedSymbol(symbol);
    setOrderType(effectiveTrading.defaultOrderType);
    setMarginInput(String(topbarSeedMargin(symbol)));
    setPriceInput("");
  }

  const lastPrice = quote?.last ?? 0;
  const bid = lastPrice > 0 ? lastPrice * 0.9999 : 0;
  const ask = lastPrice > 0 ? lastPrice * 1.0001 : 0;
  const parsedPrice = Number(priceInput);
  const customPrice =
    orderType !== "market" && Number.isFinite(parsedPrice) && parsedPrice > 0
      ? parsedPrice
      : 0;

  const marginVal = Number(marginInput);
  const validMargin = Number.isFinite(marginVal) && marginVal > 0 ? marginVal : 0;

  const buyRefPrice = orderType === "market" ? ask : customPrice;
  const sellRefPrice = orderType === "market" ? bid : customPrice;
  const previewPrice = orderType === "market" ? lastPrice : customPrice || lastPrice;

  const step = qtyStepFor(symbol);
  const estQty =
    previewPrice > 0 && validMargin > 0
      ? quantizeQtyToStep((validMargin * Math.max(1, leverage)) / previewPrice, step)
      : 0;
  const notional = estQty * previewPrice;
  const capBlocked = riskCaps != null && estQty > 0 && notional > riskCaps.maxOrderNotionalUsd;
  const capReason = capBlocked && riskCaps
    ? `Order notional ${notional.toFixed(2)} USD exceeds max order notional ${riskCaps.maxOrderNotionalUsd} USD`
    : null;

  const available = account?.available ?? account?.balance ?? 0;
  const maxNotional = available * Math.max(1, leverage);
  const maxQty =
    previewPrice > 0 && available > 0
      ? quantizeQtyToStep(maxNotional / previewPrice, step)
      : 0;
  const sliderPct =
    available > 0 ? Math.max(0, Math.min(100, Math.round((validMargin / available) * 100))) : 0;

  const disconnected = connectedBroker !== "binance";
  const profileBlocked =
    livePhase === "switching" ||
    livePhase === "degraded" ||
    livePhase === "failed" ||
    livePhase === "detached" ||
    (connectedBroker === "binance" &&
      liveProfileId !== null &&
      (!liveReady || livePhase !== "ready"));
  const haltReason = !disconnected && !profileBlocked ? tradingHaltReason() : null;

  const needsPrice = orderType !== "market" && !(customPrice > 0);
  const disabled =
    disconnected ||
    profileBlocked ||
    !quote ||
    !feedLive ||
    orderSubmitting ||
    haltReason !== null ||
    capBlocked ||
    !(validMargin > 0) ||
    needsPrice;

  const disabledReason = capReason ?? (orderSubmitting
    ? "Order submission in progress"
    : disconnected
      ? "Connect a broker profile to trade"
      : profileBlocked
        ? "Trading halted: profile switch in progress"
        : haltReason
          ? `Trading halted: ${haltReason}`
          : !quote || !feedLive
            ? "Trading halted: market data not live"
            : !(validMargin > 0)
              ? "Enter a margin amount"
              : needsPrice
                ? `Enter a ${orderType} price`
                : undefined);

  const applyMarginPct = (pct: number) => {
    if (!(available > 0)) return;
    if (pct <= 0) {
      setMarginInput("0");
      return;
    }
    const raw = (available * pct) / 100;
    const rounded = raw >= 10 ? Math.floor(raw) : Number(raw.toFixed(2));
    const next = Math.max(0, rounded);
    setMarginInput(String(next));
    if (next > 0) {
      patchSymbolTrading(symbol, { sizingMode: "fixed", margin: next });
    }
  };

  const handleOrderTypeChange = (next: OrderType) => {
    setOrderType(next);
    if (next !== "market" && !priceInput && lastPrice > 0) {
      setPriceInput(formatPrice(symbol, lastPrice).replace(/,/g, ""));
    }
  };

  const submitSide = (side: "buy" | "sell") => {
    if (disabled) return;
    const refPrice = side === "buy" ? buyRefPrice : sellRefPrice;
    if (!(refPrice > 0)) return;
    const qty = quantizeQtyToStep(
      (validMargin * Math.max(1, leverage)) / refPrice,
      step,
    );
    if (!(qty > 0)) return;
    submitOrderFromUi({
      symbol,
      side,
      type: orderType,
      price: refPrice,
      qty,
      clientOrderId: newClientOrderId(),
    });
  };

  const isProd = liveProfileId === "binance-production";
  const accountText = disconnected
    ? "Connect"
    : profileLabel(liveProfileId ?? "binance-testnet");
  const marginModeLabel = (activePosition?.marginType ?? "Cross").toUpperCase();
  const changePct = quote?.changePct ?? null;

  return (
    <aside
      aria-label="Order entry"
      className={`flex h-full w-[308px] shrink-0 flex-col gap-2 overflow-y-auto px-3 py-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
        orderPanelSide === "left" ? "border-r" : "border-l"
      }`}
      style={{ borderColor: "var(--app-border)" }}
    >
      {/* Header: Symbol + 24h change + Broker Account Switcher + Dock Side Toggle */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-[length:var(--app-fs-12)] font-bold tracking-[0.02em] text-(--app-text)">
            {formatTicker(symbol)}
          </span>
          <span className="text-[length:var(--app-fs-11)] font-semibold tabular-nums text-(--app-text)">
            {quote ? formatPrice(symbol, quote.last) : "—"}
          </span>
          {changePct !== null ? (
            <span
              className="text-[length:var(--app-fs-10)] font-semibold tabular-nums"
              style={{
                color: changePct >= 0 ? "var(--app-up)" : "var(--app-down)",
              }}
            >
              {formatSignedNum(changePct, 2)}%
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <ProfileConnectMenu
            anchorFixed
            showSessionActions
            menuClassName=""
            trigger={({ open, toggle }) => (
              <button
                type="button"
                onClick={toggle}
                aria-haspopup="menu"
                aria-expanded={open}
                className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[4px] border px-1.5 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.06em] transition-colors hover:bg-(--app-hover)"
                style={{
                  borderColor: "var(--app-border)",
                  color: disconnected
                    ? "var(--app-muted)"
                    : isProd
                      ? "#f0b90b"
                      : "var(--app-up)",
                }}
                title="Switch broker account, disconnect, or log out"
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{
                    backgroundColor: disconnected
                      ? "var(--app-faint)"
                      : isProd
                        ? "#f0b90b"
                        : "var(--app-up)",
                  }}
                />
                <span>{accountText}</span>
                <ChevronDown size={11} className="text-(--app-muted)" />
              </button>
            )}
          />

          <button
            type="button"
            onClick={toggleOrderPanelSide}
            aria-label={
              orderPanelSide === "left"
                ? "Move order panel to right side"
                : "Move order panel to left side"
            }
            title={
              orderPanelSide === "left"
                ? "Move order panel to right side"
                : "Move order panel to left side"
            }
            className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[4px] border text-(--app-muted) transition-colors hover:bg-(--app-hover) hover:text-(--app-text)"
            style={{ borderColor: "var(--app-border)" }}
          >
            {orderPanelSide === "left" ? <PanelRight size={12} /> : <PanelLeft size={12} />}
          </button>
        </div>
      </div>

      {/* Margin Mode + Available Balance */}
      <div className="flex items-center justify-between gap-2">
        <span
          className="inline-flex h-[22px] items-center rounded-[4px] border px-2 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.06em] text-(--app-muted)"
          style={{
            borderColor: "var(--app-border)",
            background: "color-mix(in srgb, var(--app-hover) 35%, transparent)",
          }}
          title="Futures margin mode"
        >
          {marginModeLabel}
        </span>

        <div className="text-[length:var(--app-fs-10)] tabular-nums text-(--app-muted)">
          Avbl{" "}
          <span className="font-semibold text-(--app-text)">
            {formatNum(available)}
          </span>{" "}
          <span className="text-(--app-faint)">USDT</span>
        </div>
      </div>

      {/* Leverage Strip (10x / 20x / 30x / 50x / 100x) */}
      <div
        className="flex items-center rounded-[4px] border p-0.5"
        style={{
          borderColor: "var(--app-border)",
          background: "color-mix(in srgb, var(--app-hover) 20%, transparent)",
        }}
        role="group"
        aria-label="Leverage"
      >
        {LEVERAGE_PRESETS.map((lev) => {
          const active = leverage === lev;
          return (
            <button
              key={lev}
              type="button"
              aria-pressed={active}
              onClick={() => patchSymbolTrading(symbol, { leverage: lev })}
              className="flex-1 rounded-[3px] py-0.5 text-[length:var(--app-fs-10)] font-semibold tabular-nums transition-colors"
              style={
                active
                  ? {
                      background: "var(--app-hover)",
                      color: "var(--app-text)",
                    }
                  : { color: "var(--app-muted)" }
              }
            >
              {lev}x
            </button>
          );
        })}
      </div>

      {/* Order Type Tabs */}
      <div
        className="flex items-center border-b"
        style={{ borderColor: "var(--app-border)" }}
        role="tablist"
        aria-label="Order type"
      >
        {ORDER_TYPES.map((t) => {
          const active = orderType === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => handleOrderTypeChange(t.id)}
              className="relative flex-1 pb-1.5 pt-0.5 text-[length:var(--app-fs-11)] font-semibold uppercase tracking-[0.06em] transition-colors"
              style={{
                color: active ? "var(--app-text)" : "var(--app-muted)",
              }}
            >
              {t.label}
              {active ? (
                <span
                  className="absolute bottom-0 left-2 right-2 h-[2px] rounded-full"
                  style={{ background: "var(--app-warn)" }}
                />
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Price Input (Limit / Stop) or Market Bid/Ask indicator */}
      {orderType !== "market" ? (
        <div
          className="flex items-center justify-between gap-2 rounded-[4px] border px-2.5 py-1.5"
          style={{
            borderColor: "var(--app-border)",
            background: "color-mix(in srgb, var(--app-hover) 25%, transparent)",
          }}
        >
          <span className="shrink-0 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.06em] text-(--app-muted)">
            {orderType === "limit" ? "Limit Price" : "Stop Price"}
          </span>
          <input
            type="number"
            min="0"
            step="any"
            aria-label={`${orderType} price`}
            placeholder={lastPrice > 0 ? formatPrice(symbol, lastPrice) : "0.00"}
            value={priceInput}
            onChange={(e) => setPriceInput(e.target.value)}
            className="w-full min-w-0 bg-transparent text-right text-[length:var(--app-fs-12)] font-semibold tabular-nums text-(--app-text) outline-none"
          />
          <button
            type="button"
            disabled={!(lastPrice > 0)}
            onClick={() =>
              setPriceInput(formatPrice(symbol, lastPrice).replace(/,/g, ""))
            }
            className="shrink-0 rounded-[3px] px-1.5 py-0.5 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.04em] text-(--app-accent) hover:bg-(--app-hover) disabled:opacity-40"
            title="Fill with current last price"
          >
            Last
          </button>
        </div>
      ) : null}

      {/* Margin Input */}
      <div
        className="flex items-center justify-between gap-2 rounded-[4px] border px-2.5 py-1.5"
        style={{
          borderColor: "var(--app-border)",
          background: "color-mix(in srgb, var(--app-hover) 25%, transparent)",
        }}
      >
        <span className="shrink-0 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.06em] text-(--app-muted)">
          Margin
        </span>
        <input
          type="number"
          min="0"
          step="any"
          aria-label="Order margin in USDT"
          value={marginInput}
          onChange={(e) => {
            setMarginInput(e.target.value);
            const next = Number(e.target.value);
            if (Number.isFinite(next) && next > 0) {
              patchSymbolTrading(symbol, { sizingMode: "fixed", margin: next });
            }
          }}
          className="w-full min-w-0 bg-transparent text-right text-[length:var(--app-fs-12)] font-semibold tabular-nums text-(--app-text) outline-none"
        />
        <span className="shrink-0 text-[length:var(--app-fs-10)] font-semibold text-(--app-faint)">
          USDT
        </span>
      </div>

      {/* Margin Percentage Slider + Ticks */}
      <div className="flex flex-col gap-1 px-0.5">
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          aria-label="Margin percentage of available balance"
          disabled={!(available > 0)}
          value={sliderPct}
          onChange={(e) => applyMarginPct(Number(e.target.value))}
          className="h-1 w-full cursor-pointer accent-[var(--app-warn)] disabled:cursor-not-allowed disabled:opacity-40"
        />
        <div className="flex items-center justify-between">
          {MARGIN_SLIDER_TICKS.map((pct) => (
            <button
              key={pct}
              type="button"
              disabled={!(available > 0)}
              onClick={() => applyMarginPct(pct)}
              className="text-[length:var(--app-fs-9)] font-semibold tabular-nums text-(--app-muted) transition-colors hover:text-(--app-text) disabled:cursor-not-allowed disabled:opacity-40"
            >
              {pct === 100 ? "Max" : `${pct}%`}
            </button>
          ))}
        </div>
      </div>

      {/* Order Details Breakdown */}
      <div
        className="grid grid-cols-2 gap-x-3 gap-y-1 rounded-[4px] border px-2.5 py-1.5 text-[length:var(--app-fs-10)] tabular-nums"
        style={{
          borderColor: "var(--app-border)",
          background: "color-mix(in srgb, var(--app-hover) 18%, transparent)",
        }}
      >
        <div className="flex items-baseline justify-between gap-1">
          <span className="text-(--app-muted)">Size</span>
          <span className="font-semibold text-(--app-text)">
            {estQty > 0 ? `${estQty} ${symbolInfo.base}` : `0 ${symbolInfo.base}`}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-1">
          <span className="text-(--app-muted)">Notional</span>
          <span className="font-semibold text-(--app-text)">
            ${formatNum(notional)}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-1">
          <span className="text-(--app-muted)">Max Open</span>
          <span className="font-medium text-(--app-text)">
            {maxQty > 0 ? `${maxQty} ${symbolInfo.base}` : "—"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-1">
          <span className="text-(--app-muted)">Orders</span>
          <span className="font-medium text-(--app-text)">{openOrdersCount} open</span>
        </div>
      </div>

      {/* Active Position Strip for the current symbol (if open) */}
      {activePosition ? (
        <div
          className="flex items-center justify-between gap-2 rounded-[4px] border px-2 py-1 text-[length:var(--app-fs-10)] tabular-nums"
          style={{
            borderColor: "var(--app-border)",
            background: "color-mix(in srgb, var(--app-hover) 30%, transparent)",
          }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className="font-bold uppercase"
              style={{
                color:
                  activePosition.side === "long" ? "var(--app-up)" : "var(--app-down)",
              }}
            >
              {activePosition.side}
            </span>
            <span className="truncate font-semibold text-(--app-text)">
              {activePosition.qty}
            </span>
            <span
              className="font-semibold"
              style={{
                color:
                  activePosition.unrealized >= 0 ? "var(--app-up)" : "var(--app-down)",
              }}
            >
              {formatSignedUsd(activePosition.unrealized)}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void dispatchClosePosition(symbol)}
            className="shrink-0 rounded-[3px] border px-1.5 py-0.5 text-[length:var(--app-fs-9)] font-semibold uppercase tracking-[0.04em] text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
            style={{ borderColor: "var(--app-border)" }}
            title={`Close ${symbol} position at market`}
          >
            Close
          </button>
        </div>
      ) : null}

      {/* Halt Warning (when execution is blocked) */}
      {haltReason ? (
        <div
          className="flex items-center gap-1.5 rounded-[4px] border px-2 py-1 text-[length:var(--app-fs-10)]"
          style={{
            borderColor: "color-mix(in srgb, var(--app-down) 40%, transparent)",
            background: "color-mix(in srgb, var(--app-down) 10%, transparent)",
            color: "color-mix(in srgb, var(--app-down) 80%, var(--app-text))",
          }}
        >
          <AlertTriangle size={11} className="shrink-0" />
          <span className="truncate capitalize">{haltReason}</span>
        </div>
      ) : null}

      {/* Buy / Long & Sell / Short Execution Buttons */}
      <div className="mt-auto grid grid-cols-2 gap-2 pt-0.5">
        <button
          type="button"
          disabled={disabled || !(estQty > 0)}
          title={disabledReason}
          onClick={() => submitSide("buy")}
          className="flex h-[32px] flex-col items-center justify-center rounded-[4px] border px-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40"
          style={{
            borderColor: "color-mix(in srgb, var(--app-up) 48%, transparent)",
            background: "color-mix(in srgb, var(--app-up) 18%, transparent)",
            color: "color-mix(in srgb, var(--app-up) 84%, var(--app-text))",
          }}
        >
          <span className="text-[length:var(--app-fs-11)] font-bold uppercase leading-tight tracking-[0.06em]">
            Buy / Long
          </span>
          <span className="text-[length:var(--app-fs-9)] font-medium tabular-nums leading-tight opacity-85">
            {orderType === "market"
              ? quote
                ? formatPrice(symbol, ask)
                : "—"
              : customPrice > 0
                ? formatPrice(symbol, customPrice)
                : "Enter price"}
          </span>
        </button>

        <button
          type="button"
          disabled={disabled || !(estQty > 0)}
          title={disabledReason}
          onClick={() => submitSide("sell")}
          className="flex h-[32px] flex-col items-center justify-center rounded-[4px] border px-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40"
          style={{
            borderColor: "color-mix(in srgb, var(--app-down) 48%, transparent)",
            background: "color-mix(in srgb, var(--app-down) 18%, transparent)",
            color: "color-mix(in srgb, var(--app-down) 84%, var(--app-text))",
          }}
        >
          <span className="text-[length:var(--app-fs-11)] font-bold uppercase leading-tight tracking-[0.06em]">
            Sell / Short
          </span>
          <span className="text-[length:var(--app-fs-9)] font-medium tabular-nums leading-tight opacity-85">
            {orderType === "market"
              ? quote
                ? formatPrice(symbol, bid)
                : "—"
              : customPrice > 0
                ? formatPrice(symbol, customPrice)
                : "Enter price"}
          </span>
        </button>
      </div>
    </aside>
  );
}
