export type Timeframe =
  | "1m"
  | "3m"
  | "5m"
  | "15m"
  | "30m"
  | "1h"
  | "2h"
  | "4h"
  | "1D"
  | "1W"
  | "1M";

export type LayoutCount = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;

export type DrawingTool =
  | "cursor"
  | "zoom"
  | "trend"
  | "hray"
  | "channel"
  | "fib"
  | "path"
  | "dcurve"
  | "position"
  | "long"
  | "short"
  | "rect"
  | "circle"
  | "arrowUp"
  | "arrowDown"
  | "text";

export type IndicatorId =
  | "vwap"
  | "ema"
  | "bb"
  | "rsi"
  | "stoch"
  | "atr"
  | "adx";

export type Candle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type Quote = {
  symbol: string;
  last: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  change: number;
  changePct: number;
  rsi: number | null;
  atr: number | null;
  /** UTC-day stats from the forming 1D bar (absent until it loads). */
  dayOpen?: number;
  dayHigh?: number;
  dayLow?: number;
};

export type SymbolInfo = {
  symbol: string;
  base: string;
  quote: string;
  name: string;
  precision: number;
  /** Binance contract type when known. */
  contractType?: "PERPETUAL" | "TRADIFI_PERPETUAL";
  /** Binance underlying class when known (COIN, EQUITY, COMMODITY, …). */
  underlyingType?: string;
  /** LOT_SIZE stepSize from exchangeInfo — quantity must be a multiple of it. */
  stepSize?: string;
  /** LOT_SIZE minQty from exchangeInfo — quantity must not fall below it. */
  minQty?: string;
  /** PRICE_FILTER tickSize as a decimal string — the finest price step. */
  tick?: string;
};

export type WatchlistGroup = {
  id: string;
  name: string;
  collapsed: boolean;
  symbols: string[];
};

export type ChartPoint = {
  time: number;
  price: number;
};

/** TradingView-style visibility ranges by resolution family. */
export type VisibilityBand = {
  enabled: boolean;
  min: number;
  max: number;
};

export type ObjectVisibility = {
  ticks: boolean;
  seconds: VisibilityBand;
  minutes: VisibilityBand;
  hours: VisibilityBand;
  days: VisibilityBand;
  weeks: VisibilityBand;
  months: VisibilityBand;
  ranges: boolean;
};

export const DEFAULT_OBJECT_VISIBILITY: ObjectVisibility = {
  ticks: true,
  seconds: { enabled: true, min: 1, max: 59 },
  minutes: { enabled: true, min: 1, max: 59 },
  hours: { enabled: true, min: 1, max: 24 },
  days: { enabled: true, min: 1, max: 366 },
  weeks: { enabled: true, min: 1, max: 52 },
  months: { enabled: true, min: 1, max: 12 },
  ranges: true,
};

export type DrawingLineStyle = "solid" | "dashed" | "dotted";
export type DrawingExtend = "none" | "left" | "right" | "both";
export type DrawingTextVAlign = "top" | "middle" | "bottom";
export type DrawingTextHAlign = "left" | "center" | "right";
export type FibLevelsFormat = "percents" | "values";

export type FibLevel = {
  level: number;
  color: string;
  visible: boolean;
};

export type PositionRiskUnit = "percent" | "money";
export type PositionAccountSizeMode = "default" | "custom";
export type PositionQtyPrecision = "default" | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 8;

/** Which labels appear in long/short position info pills. */
export type PositionStatKey =
  | "tpOffset"
  | "tpPercent"
  | "tpTicks"
  | "tpPnl"
  | "slOffset"
  | "slPercent"
  | "slTicks"
  | "slPnl"
  | "qty"
  | "risk"
  | "rr";

export type Drawing = {
  id: string;
  tool: Exclude<DrawingTool, "cursor" | "zoom">;
  points: ChartPoint[];
  text?: string;
  color: string;
  hidden?: boolean;
  /** Study pane instance ID this drawing is attached to (undefined = main chart). */
  studyInstanceId?: string;
  lineWidth?: 1 | 2 | 3 | 4;
  lineStyle?: DrawingLineStyle;
  extend?: DrawingExtend;
  textColor?: string;
  textSize?: number;
  textBold?: boolean;
  textItalic?: boolean;
  textAlignV?: DrawingTextVAlign;
  textAlignH?: DrawingTextHAlign;
  showMiddlePoint?: boolean;
  showPriceLabels?: boolean;
  /** Rectangle / circle: fill color (supports rgba). */
  fillColor?: string;
  /** Rectangle / circle: show background fill. Rect default true; circle default false. */
  fillVisible?: boolean;
  /** Rectangle: middle horizontal line color. */
  middleLineColor?: string;
  /** Rectangle: middle horizontal line style. */
  middleLineStyle?: DrawingLineStyle;
  /** Fib: show trend line between anchors. */
  fibTrendVisible?: boolean;
  fibTrendColor?: string;
  fibTrendStyle?: DrawingLineStyle;
  /** Fib: level definitions (value + color + visibility). */
  fibLevels?: FibLevel[];
  fibUseOneColor?: boolean;
  fibOneColor?: string;
  fibBackground?: boolean;
  /** 0–100. */
  fibBackgroundOpacity?: number;
  fibReverse?: boolean;
  fibShowPrices?: boolean;
  fibShowLevels?: boolean;
  fibLevelsFormat?: FibLevelsFormat;
  fibLabelH?: DrawingTextHAlign;
  fibLabelV?: DrawingTextVAlign;
  fibShowText?: boolean;
  fibLogScale?: boolean;
  visibility?: ObjectVisibility;
  /** Long/short: unix time of the candle that first hit take-profit (freezes the live price line). */
  positionTargetHitTime?: number;
  /** Long/short style: stop-zone fill (supports rgba). */
  stopColor?: string;
  /** Long/short style: target-zone fill (supports rgba). */
  targetColor?: string;
  /** Long/short: shrink info pills. Default true. */
  compactStats?: boolean;
  /** Long/short: show info pills even when the drawing is not selected. Default false. */
  alwaysShowStats?: boolean;
  /** Long/short: which stats appear in the info pills. */
  positionStats?: PositionStatKey[];
  /** Long/short inputs — when unset, fall back to account / symbol trading defaults. */
  positionAccountSizeMode?: PositionAccountSizeMode;
  positionAccountSize?: number;
  positionLotSize?: number;
  positionRisk?: number;
  positionRiskUnit?: PositionRiskUnit;
  positionLeverage?: number;
  positionQtyPrecision?: PositionQtyPrecision;
};

export type ChartSettings = {
  candleStyle:
    | "hollow"
    | "solid"
    | "bars"
    | "line"
    | "area"
    | "baseline"
    | "heikinashi";
  colorBasedOnPrevClose: boolean;
  bodyVisible: boolean;
  borderVisible: boolean;
  wickVisible: boolean;
  bodyUpColor: string;
  bodyDownColor: string;
  borderUpColor: string;
  borderDownColor: string;
  wickUpColor: string;
  wickDownColor: string;
  pricePrecision: "default" | "0" | "1" | "2" | "3" | "4" | "5" | "6" | "8";
  timezone: string;
  showLogo: boolean;
  showTitle: boolean;
  titleMode: "symbol" | "description";
  showMarketStatus: boolean;
  showChartValues: boolean;
  showBarChange: boolean;
  showVolume: boolean;
  showLastDayChange: boolean;
  showIndicatorLegend: boolean;
  showIndicatorInputs: boolean;
  showIndicatorValues: boolean;
  showIndicatorBackground: boolean;
  indicatorBackgroundOpacity: number;
  invertScale: boolean;
  priceScaleMode: "normal" | "logarithmic" | "percentage" | "indexed100";
  noOverlappingLabels: boolean;
  showPlusButton: boolean;
  countdownToBarClose: boolean;
  lastPriceDisplay: "value" | "line" | "value_line" | "hidden";
  prevDayClose: "value" | "line" | "hidden";
  highLowDisplay: "value" | "line" | "hidden";
  bidAskDisplay: "value" | "line" | "hidden";
  dayOfWeekOnLabels: boolean;
  dateFormat: "MMM dd, yyyy" | "yyyy-MM-dd" | "dd/MM/yyyy" | "MM/dd/yyyy";
  timeHoursFormat: "12" | "24";
  backgroundColor: string;
  grid: boolean;
  vertGrid: boolean;
  horzGridColor: string;
  vertGridColor: string;
  paneSeparatorColor: string;
  crosshairColor: string;
  crosshairStyle: "solid" | "dashed" | "dotted";
  /** Highlight the candle under the crosshair across indicator panes (on by default). */
  indicatorCrosshairHighlight: boolean;
  /** True only after the user changes the highlight toggle; protects a manual off choice. */
  indicatorCrosshairHighlightConfigured: boolean;
  /** CSS color for the indicator-pane highlight; alpha carries the opacity. */
  indicatorCrosshairHighlightColor: string;
  watermark: boolean;
  scaleTextColor: string;
  scaleFontSize: number;
  scaleLineColor: string;
  marginTop: number;
  marginBottom: number;
  marginRightBars: number;
  logScale: boolean;
  showBuySell: boolean;
  oneClickTrading: boolean;
  executionSound: boolean;
  executionSoundVolume: number;
  executionSoundName: "alarm" | "beep" | "chime";
  showOnlyRejectionNotifications: boolean;
  showLegend: boolean;
  showAlertLines: boolean;
  /** Sound when a price alert fires — separate from execution sounds. */
  alertSound: boolean;
  /** Desktop notification when a price alert fires (needs browser permission). */
  alertDesktop: boolean;
  showOrderLines: boolean;
  showPositionLines: boolean;
  showTpSlLines: boolean;
  showLiqLines: boolean;
  /** Which side of the chart the on-chart trade manager pill is pinned to. */
  tradePillSide: "left" | "right";
  alertLineColor: string;
  buyLineColor: string;
  sellLineColor: string;
  tpLineColor: string;
  slLineColor: string;
  liqLineColor: string;
  defaultQty: number;
  defaultLeverage: number;
  /** Order type the Buy/Sell buttons submit with (per-symbol overrides win when saved). */
  defaultOrderType: "market" | "limit";
  showIdeas: boolean;
  ideasFilter: "all" | "following" | "mine";
  sessionBreaks: boolean;
  sessionBreakColor: string;
  sessionBreakLineStyle: DrawingLineStyle;
  sessionBreakLineWidth: 1 | 2 | 3 | 4;
  economicEvents: boolean;
  onlyFutureEvents: boolean;
  eventsBreaks: boolean;
  eventsBreakColor: string;
  latestNews: boolean;
  newsNotification: boolean;
};

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  candleStyle: "solid",
  colorBasedOnPrevClose: false,
  bodyVisible: true,
  borderVisible: true,
  wickVisible: true,
  bodyUpColor: "#b2b5be",
  bodyDownColor: "#787b86",
  borderUpColor: "#b2b5be",
  borderDownColor: "#787b86",
  wickUpColor: "#b2b5be",
  wickDownColor: "#787b86",
  pricePrecision: "default",
  timezone: "UTC",
  showLogo: true,
  showTitle: false,
  titleMode: "symbol",
  showMarketStatus: true,
  showChartValues: true,
  showBarChange: true,
  showVolume: true,
  showLastDayChange: false,
  showIndicatorLegend: true,
  showIndicatorInputs: false,
  showIndicatorValues: false,
  showIndicatorBackground: true,
  indicatorBackgroundOpacity: 100,
  invertScale: false,
  priceScaleMode: "normal",
  noOverlappingLabels: true,
  showPlusButton: true,
  countdownToBarClose: false,
  lastPriceDisplay: "value_line",
  prevDayClose: "hidden",
  highLowDisplay: "hidden",
  bidAskDisplay: "hidden",
  dayOfWeekOnLabels: false,
  dateFormat: "MMM dd, yyyy",
  timeHoursFormat: "12",
  backgroundColor: "#000000",
  grid: true,
  vertGrid: false,
  horzGridColor: "#141414",
  vertGridColor: "#141414",
  paneSeparatorColor: "#222222",
  crosshairColor: "#758696",
  crosshairStyle: "dashed",
  indicatorCrosshairHighlight: true,
  indicatorCrosshairHighlightConfigured: false,
  indicatorCrosshairHighlightColor: "#787b8666",
  watermark: true,
  scaleTextColor: "#d1d4dc",
  scaleFontSize: 12,
  scaleLineColor: "#222222",
  marginTop: 6,
  marginBottom: 16,
  marginRightBars: 6,
  logScale: false,
  showBuySell: true,
  oneClickTrading: false,
  executionSound: false,
  executionSoundVolume: 70,
  executionSoundName: "alarm",
  showOnlyRejectionNotifications: false,
  showLegend: true,
  showAlertLines: true,
  alertSound: true,
  alertDesktop: false,
  showOrderLines: true,
  showPositionLines: true,
  showTpSlLines: true,
  showLiqLines: true,
  tradePillSide: "left",
  alertLineColor: "#ff9800",
  buyLineColor: "#089981",
  sellLineColor: "#f23645",
  tpLineColor: "#26a69a",
  slLineColor: "#ef5350",
  liqLineColor: "#ff6d00",
  defaultQty: 0.01,
  defaultLeverage: 10,
  defaultOrderType: "market",
  showIdeas: false,
  ideasFilter: "all",
  sessionBreaks: true,
  sessionBreakColor: "#787b86",
  sessionBreakLineStyle: "dashed",
  sessionBreakLineWidth: 1,
  economicEvents: true,
  onlyFutureEvents: true,
  eventsBreaks: false,
  eventsBreakColor: "#f23645",
  latestNews: true,
  newsNotification: true,
};

export type ContextMenuState = {
  x: number;
  y: number;
  paneId: string;
  price: number;
  time: number | null;
} | null;

export type ReplayState = {
  paneId: string;
  index: number;
  total: number;
  playing: boolean;
  speed: number;
  /** Vela replay cursor — epoch-ms of the newest bar on screen (Vela-owned). */
  cursorTime?: number | null;
  /** Bars still hidden by the replay (from Vela's replay:start/step events). */
  remaining?: number | null;
} | null;

export type ChartTemplate = {
  id: string;
  name: string;
  settings: ChartSettings;
};

export type DockId =
  | "strategy"
  | "alerts"
  | "calendar" // News & Calendar (combined)
  | "objects"
  | "scripts" // Pine script editor (Vela scripting engine)
  | "journal" // Trade Journal preview (expand opens the full suite)
  | "tape" // Order-flow tape (display-only aggregate trades)
  | "depth" // DOM ladder (display-only partial book depth)
  | "admin"; // Operations Console preview (expand opens /admin)

export type PriceAlert = {
  id: string;
  symbol: string;
  price: number;
  side: "above" | "below";
  enabled: boolean;
};

/** One firing of a price alert. Session-scoped history (never persisted): it is
 *  the "what did I miss" list, not a durable audit trail. */
export type AlertHit = {
  id: string;
  alertId: string;
  symbol: string;
  /** The level the alert was set at. */
  price: number;
  side: "above" | "below";
  /** The quote price when it crossed. */
  last: number;
  /** Epoch ms. */
  at: number;
};

export type ChartOrder = {
  id: string;
  symbol: string;
  side: "buy" | "sell";
  type: "limit" | "stop" | "market";
  price: number;
  qty: number;
  /** Optional idempotency key guarding against replayed submissions. */
  clientOrderId?: string;
};

export type ChartPosition = {
  id: string;
  symbol: string;
  side: "long" | "short";
  entry: number;
  qty: number;
  tp: number | null;
  sl: number | null;
  leverage: number;
  liq: number | null;
  /** Unix ms when the position was first opened. */
  openedAt?: number;
};

export type OrderHistoryEntry = {
  id: string;
  time: number;
  closingTime?: number;
  symbol: string;
  side: "buy" | "sell";
  type: "market" | "limit" | "stop";
  qty: number;
  price: number;
  limitPrice?: number | null;
  stopPrice?: number | null;
  fillPrice?: number;
  status: "filled" | "cancelled" | "rejected";
  leverage?: number;
  margin?: number;
  /** Optional idempotency key from the originating submission. */
  clientOrderId?: string;
};

export type BalanceHistoryEntry = {
  id: string;
  time: number;
  type: "margin_lock" | "margin_release" | "realized_pnl" | "deposit" | "withdrawal";
  amount: number;
  balanceAfter: number;
  note: string;
  symbol?: string;
};

/** Event-log style trading journal (Time + Text). */
export type JournalEntry = {
  id: string;
  time: number;
  text: string;
};

export type PaneIndicators = Record<IndicatorId, boolean>;

export type IndicatorLineWidth = 1 | 2 | 3 | 4;

/** Shared line appearance for multi-line studies. */
export type IndicatorLineStyleSettings = {
  color: string;
  /** 0–100 */
  opacity: number;
  lineWidth: IndicatorLineWidth;
  lineStyle: DrawingLineStyle;
};

export type MaSource = "close" | "open" | "high" | "low" | "hl2" | "hlc3" | "ohlc4";
export type MaSmoothingType = "none" | "sma" | "ema" | "smma" | "wma";
export type VwapAnchorPeriod = "session" | "week" | "month";

export type VwapIndicatorSettings = {
  hideOn1DOrAbove: boolean;
  anchorPeriod: VwapAnchorPeriod;
  source: MaSource;
  offset: number;
  visible: boolean;
  color: string;
  opacity: number;
  lineWidth: IndicatorLineWidth;
  lineStyle: DrawingLineStyle;
  precision: "default" | number;
  showScaleValues: boolean;
  showStatusValues: boolean;
  showStatusInputs: boolean;
  timeframe: "chart";
  waitForTimeframeCloses: boolean;
  visibility: ObjectVisibility;
};

export type EmaIndicatorSettings = {
  period: number;
  source: MaSource;
  offset: number;
  smoothingType: MaSmoothingType;
  smoothingLength: number;
  bbStdDev: number;
  /** Show the EMA plot */
  visible: boolean;
  color: string;
  opacity: number;
  lineWidth: IndicatorLineWidth;
  lineStyle: DrawingLineStyle;
  precision: "default" | number;
  showScaleValues: boolean;
  showStatusValues: boolean;
  showStatusInputs: boolean;
  /** Reserved — only "chart" is supported today */
  timeframe: "chart";
  waitForTimeframeCloses: boolean;
  visibility: ObjectVisibility;
};

export type BbMaType = "sma" | "ema" | "smma" | "wma";

export type BbIndicatorSettings = {
  period: number;
  maType: BbMaType;
  source: MaSource;
  mult: number;
  offset: number;
  basis: IndicatorLineStyleSettings;
  upper: IndicatorLineStyleSettings;
  lower: IndicatorLineStyleSettings;
  basisVisible: boolean;
  upperVisible: boolean;
  lowerVisible: boolean;
  backgroundVisible: boolean;
  backgroundColor: string;
  /** 0–100 */
  backgroundOpacity: number;
  precision: "default" | number;
  showScaleValues: boolean;
  showStatusValues: boolean;
  showStatusInputs: boolean;
  timeframe: "chart";
  waitForTimeframeCloses: boolean;
  visibility: ObjectVisibility;
};

export type RsiIndicatorSettings = {
  period: number;
  color: string;
  opacity: number;
  lineWidth: IndicatorLineWidth;
  lineStyle: DrawingLineStyle;
  upperLevel: number;
  lowerLevel: number;
  visibility: ObjectVisibility;
};

export type StochBandSettings = IndicatorLineStyleSettings & {
  visible: boolean;
  level: number;
};

export type StochIndicatorSettings = {
  length: number;
  kSmoothing: number;
  dSmoothing: number;
  k: IndicatorLineStyleSettings;
  d: IndicatorLineStyleSettings;
  kVisible: boolean;
  dVisible: boolean;
  upper: StochBandSettings;
  middle: StochBandSettings;
  lower: StochBandSettings;
  backgroundVisible: boolean;
  backgroundColor: string;
  /** 0–100 */
  backgroundOpacity: number;
  /** Decimal places on scale; "default" = 2 */
  precision: "default" | number;
  /** Labels on price scale */
  showScaleValues: boolean;
  /** Values in status line / legend */
  showStatusValues: boolean;
  /** Inputs in status line / legend */
  showStatusInputs: boolean;
  visibility: ObjectVisibility;
};

export type AtrIndicatorSettings = {
  period: number;
  color: string;
  opacity: number;
  lineWidth: IndicatorLineWidth;
  lineStyle: DrawingLineStyle;
  visibility: ObjectVisibility;
};

export type AdxIndicatorSettings = {
  period: number;
  color: string;
  opacity: number;
  lineWidth: IndicatorLineWidth;
  lineStyle: DrawingLineStyle;
  /** Show last value on the price scale */
  showScaleValues: boolean;
  /** Show the key level midline */
  showMidline?: boolean;
  visibility: ObjectVisibility;
};

export type IndicatorSettingsMap = {
  vwap: VwapIndicatorSettings;
  ema: EmaIndicatorSettings;
  bb: BbIndicatorSettings;
  rsi: RsiIndicatorSettings;
  stoch: StochIndicatorSettings;
  atr: AtrIndicatorSettings;
  adx: AdxIndicatorSettings;
};

/** One plotted study on a chart pane (multiple of the same type allowed). */
export type IndicatorInstance = {
  id: string;
  type: IndicatorId;
  hidden?: boolean;
  settings: IndicatorSettingsMap[IndicatorId];
};

const DEFAULT_LINE = (
  color: string,
  extras: Partial<IndicatorLineStyleSettings> = {},
): IndicatorLineStyleSettings => ({
  color,
  opacity: 100,
  lineWidth: 1,
  lineStyle: "solid",
  ...extras,
});

export const DEFAULT_INDICATOR_SETTINGS: IndicatorSettingsMap = {
  vwap: {
    hideOn1DOrAbove: false,
    anchorPeriod: "session",
    source: "hlc3",
    offset: 0,
    visible: true,
    color: "#2962ff",
    opacity: 100,
    lineWidth: 1,
    lineStyle: "solid",
    precision: "default",
    showScaleValues: true,
    showStatusValues: true,
    showStatusInputs: true,
    timeframe: "chart",
    waitForTimeframeCloses: true,
    visibility: { ...DEFAULT_OBJECT_VISIBILITY },
  },
  ema: {
    period: 9,
    source: "close",
    offset: 0,
    smoothingType: "none",
    smoothingLength: 14,
    bbStdDev: 2,
    visible: true,
    color: "#2962ff",
    opacity: 100,
    lineWidth: 1,
    lineStyle: "solid",
    precision: "default",
    showScaleValues: true,
    showStatusValues: true,
    showStatusInputs: true,
    timeframe: "chart",
    waitForTimeframeCloses: true,
    visibility: { ...DEFAULT_OBJECT_VISIBILITY },
  },
  bb: {
    period: 20,
    maType: "sma",
    source: "close",
    mult: 2,
    offset: 0,
    basis: DEFAULT_LINE("#2962ff"),
    upper: DEFAULT_LINE("#f23645"),
    lower: DEFAULT_LINE("#089981"),
    basisVisible: true,
    upperVisible: true,
    lowerVisible: true,
    backgroundVisible: false,
    backgroundColor: "#2962ff",
    backgroundOpacity: 10,
    precision: "default",
    showScaleValues: true,
    showStatusValues: true,
    showStatusInputs: true,
    timeframe: "chart",
    waitForTimeframeCloses: true,
    visibility: { ...DEFAULT_OBJECT_VISIBILITY },
  },
  rsi: {
    period: 14,
    color: "#ab47bc",
    opacity: 100,
    lineWidth: 1,
    lineStyle: "solid",
    upperLevel: 70,
    lowerLevel: 30,
    visibility: { ...DEFAULT_OBJECT_VISIBILITY },
  },
  stoch: {
    length: 14,
    kSmoothing: 1,
    dSmoothing: 3,
    k: DEFAULT_LINE("#2962ff"),
    d: DEFAULT_LINE("#ff9800"),
    kVisible: true,
    dVisible: true,
    upper: { visible: true, level: 80, ...DEFAULT_LINE("#787b86", { lineStyle: "dashed" }) },
    middle: {
      visible: true,
      level: 50,
      ...DEFAULT_LINE("#4c525e", { opacity: 70, lineStyle: "dashed" }),
    },
    lower: { visible: true, level: 20, ...DEFAULT_LINE("#787b86", { lineStyle: "dashed" }) },
    backgroundVisible: true,
    backgroundColor: "#787b86",
    backgroundOpacity: 10,
    precision: "default",
    showScaleValues: true,
    showStatusValues: true,
    showStatusInputs: true,
    visibility: { ...DEFAULT_OBJECT_VISIBILITY },
  },
  atr: {
    period: 14,
    color: "#ffa726",
    opacity: 100,
    lineWidth: 1,
    lineStyle: "solid",
    visibility: { ...DEFAULT_OBJECT_VISIBILITY },
  },
  adx: {
    period: 14,
    color: "#26a69a",
    opacity: 100,
    lineWidth: 1,
    lineStyle: "solid",
    showScaleValues: true,
    showMidline: true,
    visibility: { ...DEFAULT_OBJECT_VISIBILITY },
  },
};

/** Normalize VWAP settings (fills new TV-style fields; no bands). */
export function normalizeVwapSettings(
  raw: Partial<VwapIndicatorSettings> | null | undefined,
): VwapIndicatorSettings {
  const base = DEFAULT_INDICATOR_SETTINGS.vwap;
  return {
    ...base,
    ...raw,
    hideOn1DOrAbove: raw?.hideOn1DOrAbove ?? base.hideOn1DOrAbove,
    anchorPeriod: raw?.anchorPeriod ?? base.anchorPeriod,
    source: raw?.source ?? base.source,
    offset: raw?.offset ?? base.offset,
    visible: raw?.visible ?? base.visible,
    color: raw?.color ?? base.color,
    opacity: raw?.opacity ?? base.opacity,
    lineWidth: raw?.lineWidth ?? base.lineWidth,
    lineStyle: raw?.lineStyle ?? base.lineStyle,
    precision: raw?.precision ?? base.precision,
    showScaleValues: raw?.showScaleValues ?? base.showScaleValues,
    showStatusValues: raw?.showStatusValues ?? base.showStatusValues,
    showStatusInputs: raw?.showStatusInputs ?? base.showStatusInputs,
    timeframe: "chart",
    waitForTimeframeCloses: raw?.waitForTimeframeCloses ?? base.waitForTimeframeCloses,
    visibility: { ...base.visibility, ...raw?.visibility },
  };
}

/** Normalize EMA settings (migrates legacy multi-line / minimal shape). */
export function normalizeEmaSettings(
  raw: Partial<EmaIndicatorSettings> & {
    lines?: Array<{
      period?: number;
      color?: string;
      opacity?: number;
      lineWidth?: IndicatorLineWidth;
      lineStyle?: DrawingLineStyle;
    }>;
  } | null | undefined,
): EmaIndicatorSettings {
  const base = DEFAULT_INDICATOR_SETTINGS.ema;
  const legacy = raw?.lines?.[0];
  const rest = { ...(raw ?? {}) } as Partial<EmaIndicatorSettings>;
  delete (rest as Partial<EmaIndicatorSettings> & { lines?: unknown }).lines;
  return {
    ...base,
    ...rest,
    period: raw?.period ?? legacy?.period ?? base.period,
    source: raw?.source ?? base.source,
    offset: raw?.offset ?? base.offset,
    smoothingType: raw?.smoothingType ?? base.smoothingType,
    smoothingLength: raw?.smoothingLength ?? base.smoothingLength,
    bbStdDev: raw?.bbStdDev ?? base.bbStdDev,
    visible: raw?.visible ?? true,
    color: raw?.color ?? legacy?.color ?? base.color,
    opacity: raw?.opacity ?? legacy?.opacity ?? base.opacity,
    lineWidth: raw?.lineWidth ?? legacy?.lineWidth ?? base.lineWidth,
    lineStyle: raw?.lineStyle ?? legacy?.lineStyle ?? base.lineStyle,
    precision: raw?.precision ?? base.precision,
    showScaleValues: raw?.showScaleValues ?? base.showScaleValues,
    showStatusValues: raw?.showStatusValues ?? base.showStatusValues,
    showStatusInputs: raw?.showStatusInputs ?? base.showStatusInputs,
    timeframe: "chart",
    waitForTimeframeCloses: raw?.waitForTimeframeCloses ?? base.waitForTimeframeCloses,
    visibility: { ...base.visibility, ...raw?.visibility },
  };
}

/** Normalize Bollinger Bands settings (fills new TV-style fields). */
export function normalizeBbSettings(
  raw: Partial<BbIndicatorSettings> | null | undefined,
): BbIndicatorSettings {
  const base = DEFAULT_INDICATOR_SETTINGS.bb;
  return {
    ...base,
    ...raw,
    period: raw?.period ?? base.period,
    maType: raw?.maType ?? base.maType,
    source: raw?.source ?? base.source,
    mult: raw?.mult ?? base.mult,
    offset: raw?.offset ?? base.offset,
    basis: { ...base.basis, ...raw?.basis },
    upper: { ...base.upper, ...raw?.upper },
    lower: { ...base.lower, ...raw?.lower },
    basisVisible: raw?.basisVisible ?? base.basisVisible,
    upperVisible: raw?.upperVisible ?? base.upperVisible,
    lowerVisible: raw?.lowerVisible ?? base.lowerVisible,
    backgroundVisible: raw?.backgroundVisible ?? base.backgroundVisible,
    backgroundColor: raw?.backgroundColor ?? base.backgroundColor,
    backgroundOpacity: raw?.backgroundOpacity ?? base.backgroundOpacity,
    precision: raw?.precision ?? base.precision,
    showScaleValues: raw?.showScaleValues ?? base.showScaleValues,
    showStatusValues: raw?.showStatusValues ?? base.showStatusValues,
    showStatusInputs: raw?.showStatusInputs ?? base.showStatusInputs,
    timeframe: "chart",
    waitForTimeframeCloses: raw?.waitForTimeframeCloses ?? base.waitForTimeframeCloses,
    visibility: { ...base.visibility, ...raw?.visibility },
  };
}

/** Normalize Stochastic settings (also migrates legacy multi-oscillator / flat-band shape). */
export function normalizeStochSettings(
  raw: Partial<StochIndicatorSettings> & {
    oscillators?: Array<{
      length?: number;
      kSmoothing?: number;
      dSmoothing?: number;
      k?: IndicatorLineStyleSettings;
      d?: IndicatorLineStyleSettings;
    }>;
    upperLevel?: number;
    lowerLevel?: number;
  } | null | undefined,
): StochIndicatorSettings {
  const base = DEFAULT_INDICATOR_SETTINGS.stoch;
  const legacy = raw?.oscillators?.[0];
  const legacyUpper = raw?.upperLevel;
  const legacyLower = raw?.lowerLevel;
  const rest = { ...(raw ?? {}) } as Partial<StochIndicatorSettings>;
  delete (rest as Partial<StochIndicatorSettings> & { oscillators?: unknown }).oscillators;
  delete (rest as Partial<StochIndicatorSettings> & { upperLevel?: number }).upperLevel;
  delete (rest as Partial<StochIndicatorSettings> & { lowerLevel?: number }).lowerLevel;
  const mergeBand = (
    fallback: StochBandSettings,
    band: Partial<StochBandSettings> | undefined,
    legacyLevel?: number,
  ): StochBandSettings => ({
    ...fallback,
    ...band,
    level: band?.level ?? legacyLevel ?? fallback.level,
    visible: band?.visible ?? fallback.visible,
    color: band?.color ?? fallback.color,
    opacity: band?.opacity ?? fallback.opacity,
    lineWidth: band?.lineWidth ?? fallback.lineWidth,
    lineStyle: band?.lineStyle ?? fallback.lineStyle,
  });

  return {
    ...base,
    ...rest,
    length: raw?.length ?? legacy?.length ?? base.length,
    kSmoothing: raw?.kSmoothing ?? legacy?.kSmoothing ?? base.kSmoothing,
    dSmoothing: raw?.dSmoothing ?? legacy?.dSmoothing ?? base.dSmoothing,
    k: { ...base.k, ...legacy?.k, ...raw?.k },
    d: { ...base.d, ...legacy?.d, ...raw?.d },
    kVisible: raw?.kVisible ?? true,
    dVisible: raw?.dVisible ?? true,
    upper: mergeBand(base.upper, raw?.upper, legacyUpper),
    middle: mergeBand(base.middle, raw?.middle),
    lower: mergeBand(base.lower, raw?.lower, legacyLower),
    backgroundVisible: raw?.backgroundVisible ?? base.backgroundVisible,
    backgroundColor: raw?.backgroundColor ?? base.backgroundColor,
    backgroundOpacity: raw?.backgroundOpacity ?? base.backgroundOpacity,
    precision: raw?.precision ?? base.precision,
    showScaleValues: raw?.showScaleValues ?? base.showScaleValues,
    showStatusValues: raw?.showStatusValues ?? base.showStatusValues,
    showStatusInputs: raw?.showStatusInputs ?? base.showStatusInputs,
    visibility: { ...base.visibility, ...raw?.visibility },
  };
}

export type IndicatorTemplate = {
  id: string;
  name: string;
  /** Preferred: snapshot of studies on the pane. */
  studies?: Array<Pick<IndicatorInstance, "type" | "settings" | "hidden">>;
  /** Legacy on/off flags (migrated on hydrate). */
  indicators?: PaneIndicators;
  favorite?: boolean;
  lastUsedAt?: number;
};

export type ChartHover = {
  price: number;
  time: number | null;
  y: number;
  axisWidth: number;
} | null;

/** One Vela-native indicator mounted directly on a pane's chart (Vela owns legend/settings). */
export type PaneNative = {
  /** Vela native-indicator type (registry id, e.g. "macd", "order-blocks"). */
  type: string;
  inputs: Record<string, number | string | boolean>;
  /** Declaration-prop overrides (script/native props Vela exposes separately from inputs). */
  props?: Record<string, number | string | boolean>;
  hidden?: boolean;
};

export type ChartPaneState = {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  studies: IndicatorInstance[];
  /** Vela-native instances mounted on this pane's chart (persisted so they survive reloads). */
  natives?: PaneNative[];
  /** @deprecated migrated to studies[] on hydrate */
  indicators?: PaneIndicators;
  /** @deprecated migrated to studies[].hidden on hydrate */
  hiddenIndicators?: Partial<Record<IndicatorId, boolean>>;
  drawings: Drawing[];
  /** Vela cell-state document (renderer config, drawings doc, bars, session,
   *  display prefs) bridged from the workspace's `state:changed` — the
   *  chart-side persistence when the workspace runs headless (`persist:false`). */
  velaState?: Record<string, unknown>;
  /** Chart template this pane last applied or saved (survives reload). */
  activeTemplateId?: string;
};

export type WorkspaceState = {
  layoutCount: LayoutCount;
  orientation: "h" | "v";
  /** Per-layout grid track weights, keyed by `${layoutCount}-${orientation}`. */
  layoutTracks: Record<string, { cols: number[]; rows: number[] }>;
  activePaneId: string;
  panes: ChartPaneState[];
};

export type LayoutSync = {
  symbol: boolean;
  interval: boolean;
  crosshair: boolean;
  time: boolean;
  dateRange: boolean;
};

export const DEFAULT_LAYOUT_SYNC: LayoutSync = {
  symbol: false,
  interval: false,
  crosshair: true,
  time: false,
  dateRange: false,
};

/** Per-symbol order sizing / trade defaults (Buy/Sell button settings). */
export type SymbolTradingSettings = {
  /** Margin in account currency when sizingMode is "fixed". */
  margin: number;
  leverage: number;
  sizingMode: "fixed" | "percent";
  /** Margin as % of equity when sizingMode is "percent". */
  marginPercent: number;
  defaultOrderType: "market" | "limit";
  attachBrackets: boolean;
  tpPercent: number;
  slPercent: number;
  confirmOrders: boolean;
};

export const DEFAULT_SYMBOL_TRADING: SymbolTradingSettings = {
  margin: 100,
  leverage: 10,
  sizingMode: "fixed",
  marginPercent: 1,
  defaultOrderType: "market",
  attachBrackets: true,
  tpPercent: 2,
  slPercent: 1,
  confirmOrders: false,
};

export type BuySellMenuState = {
  x: number;
  y: number;
  symbol: string;
} | null;
