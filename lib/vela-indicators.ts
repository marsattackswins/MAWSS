/**
 * vela-indicators.ts
 *
 * Bridges MAWS indicator instances to Vela's indicator system.
 *
 * MAWS studies ride Vela's native catalog via
 * `chart.addNativeIndicator(type, { inputs })` — core-computed, no scripting
 * engine, full Vela pipeline (legend, settings, panes, persistence). PMO and
 * Order Blocks are registered as natives directly from MAWS
 * (lib/vela-native-indicators.ts) and are added from the Indicators menu
 * without a store study; Volume is Vela's built-in.
 *
 * Every managed indicator carries a stable id (`maws-<studyId>`) so a studies
 * change adds only what is new and removes only what is gone.
 */
import type { Vela } from "@/lib/charting";
import { DEFAULT_INDICATOR_SETTINGS } from "@/types";
import type { IndicatorInstance, PaneNative } from "@/types";

/**
 * The bridge's per-chart bookkeeping, pinned to the page.
 *
 * `next dev` re-evaluates a module when it (or something it imports) changes, and a
 * rebuilt set of maps — all keyed by a chart instance that outlives the evaluation —
 * came back EMPTY while the live charts kept their mounted indicators. The next sync
 * then treated every managed handle as foreign and mounted a second copy beside it,
 * over and over: charts accumulated duplicate VWAPs and the duplicates were persisted
 * as if the user had added them. One object per page keeps ownership; in production
 * the module is evaluated once, so this is a no-op.
 */
const bridgeHost = globalThis as typeof globalThis & {
  __mawsIndicatorBridge?: {
    managed: WeakMap<Vela, Set<string>>;
    handleToStudy: WeakMap<Vela, Map<string, string>>;
    latestStudies: WeakMap<Vela, IndicatorInstance[]>;
    errorWatch: WeakMap<Vela, { off: () => void; attempts: Map<string, number> }>;
  };
};
// `development` only: a production build evaluates modules once, and tests reset the
// module registry on purpose (a fresh bridge per case).
const bridge =
  (process.env.NODE_ENV === "development" ? bridgeHost.__mawsIndicatorBridge : undefined) ??
  (bridgeHost.__mawsIndicatorBridge = {
    managed: new WeakMap<Vela, Set<string>>(),
    handleToStudy: new WeakMap<Vela, Map<string, string>>(),
    latestStudies: new WeakMap<Vela, IndicatorInstance[]>(),
    errorWatch: new WeakMap<Vela, { off: () => void; attempts: Map<string, number> }>(),
  });

/** Ids this bridge has mounted on a chart, keyed by chart instance. */
const managed = bridge.managed;

/** Reverse map: Vela handle id → MAWS study id, per chart. */
const handleToStudy = bridge.handleToStudy;

/** Latest studies handed to each chart — what the error watcher re-runs. */
const latestStudies = bridge.latestStudies;

/** One `indicator:error` watcher per chart, with a bounded per-id retry count. */
const errorWatch = bridge.errorWatch;

const MANAGED_PREFIX = "maws-";

export function managedIndicatorId(studyId: string): string {
  return `${MANAGED_PREFIX}${studyId}`;
}

// ---------------------------------------------------------------------------
// Vela native catalog mapping
// ---------------------------------------------------------------------------

/** MAWS study type → Vela native-indicator type (core-computed, no engine). */
const NATIVE_SPEC: Partial<Record<string, string>> = {
  ema: "moving-average",
  bb: "bollinger-bands",
  rsi: "rsi",
  stoch: "stochastic",
  atr: "average-true-range",
  adx: "average-directional-index",
  vwap: "vwap",
};

/** MAWS source → Vela source key (Vela: Close/Open/High/Low/HL2/HLC3/OHLC4/HLCC4). */
function velaSource(s: string): string {
  const map: Record<string, string> = {
    close: "Close", open: "Open", high: "High", low: "Low",
    hl2: "HL2", hlc3: "HLC3", ohlc4: "OHLC4",
  };
  return map[s] ?? "Close";
}

/** MAWS smoothing type → Vela moving-average type option. */
function velaMaType(s: string): string {
  const map: Record<string, string> = {
    sma: "SMA", ema: "EMA", wma: "WMA", "smma": "RMA (SMMA)", none: "SMA",
  };
  return map[s] ?? "SMA";
}

/** MAWS VWAP anchor → Vela anchor option. */
function velaVwapAnchor(s: string): string {
  const map: Record<string, string> = {
    session: "Session", week: "Week", month: "Month",
  };
  return map[s] ?? "Session";
}

const LINE_STYLE_TO_VELA: Record<string, string> = {
  solid: "Solid",
  dashed: "Dashed",
  dotted: "Dotted",
};

/** MAWS line style → the Vela catalog's dropdown label. */
function velaLineStyle(style: unknown, fallback = "Solid"): string {
  const key = typeof style === "string" ? style.toLowerCase() : "";
  return LINE_STYLE_TO_VELA[key] ?? fallback;
}

/** The Vela catalog's dropdown label → MAWS line style (undefined when unrecognized). */
function mawsLineStyle(style: unknown): "solid" | "dashed" | "dotted" | undefined {
  const key = typeof style === "string" ? style.toLowerCase() : "";
  return key === "solid" || key === "dashed" || key === "dotted" ? key : undefined;
}

function clampWidth(value: unknown, fallback = 1): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.min(5, Math.round(value)))
    : fallback;
}

function opacityAlpha(opacity: unknown): number {
  const pct =
    typeof opacity === "number" && Number.isFinite(opacity)
      ? Math.max(0, Math.min(100, opacity))
      : 100;
  return Math.round((pct / 100) * 255);
}

/**
 * MAWS color + opacity (0–100) → one Vela color input value.
 *
 * The Vela catalog takes color inputs as CSS colors and encodes opacity in the
 * color's alpha (its own `transp` helper writes 8-digit hex), so a captured MAWS
 * `opacity` only survives the trip to the chart when it rides the color.
 */
function velaColor(color: unknown, opacity: unknown): string | undefined {
  if (typeof color !== "string" || color.trim() === "") return undefined;
  const raw = color.trim();
  const alpha = opacityAlpha(opacity);
  const hex = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(raw);
  if (hex) return `#${hex[1]}${alpha.toString(16).padStart(2, "0")}`;
  const rgba = /^rgba?\(([^)]+)\)$/i.exec(raw);
  if (rgba) {
    const parts = rgba[1].split(",").map((part) => part.trim());
    if (parts.length >= 3) {
      return `rgba(${parts[0]}, ${parts[1]}, ${parts[2]}, ${(alpha / 255).toFixed(3)})`;
    }
  }
  return raw;
}

/** The inverse of {@link velaColor}: split a Vela color input into MAWS color + opacity. */
function mawsColor(value: unknown): { color?: string; opacity?: number } {
  if (typeof value !== "string" || value.trim() === "") return {};
  const raw = value.trim();
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(raw);
  if (hex) {
    return { color: `#${hex[1]}`, opacity: Math.round((parseInt(hex[2], 16) / 255) * 100) };
  }
  const rgba = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/i.exec(raw);
  if (rgba) {
    return {
      color: `rgb(${rgba[1]}, ${rgba[2]}, ${rgba[3]})`,
      opacity: Math.round(Number.parseFloat(rgba[4]) * 100),
    };
  }
  return { color: raw };
}

/** One MAWS line style block (color + opacity + width + style) → Vela line inputs. */
function lineInputs(
  line: unknown,
  fallback: { color: string; opacity: number; lineWidth: number; lineStyle: string },
): { color: string; width: number; style: string } {
  const value = (line ?? {}) as Record<string, unknown>;
  return {
    color: velaColor(value["color"], value["opacity"]) ?? velaColor(fallback.color, fallback.opacity) ?? fallback.color,
    width: clampWidth(value["lineWidth"], fallback.lineWidth),
    style: velaLineStyle(value["lineStyle"], velaLineStyle(fallback.lineStyle)),
  };
}

/**
 * Map a MAWS study's settings onto the Vela native spec's input keys
 * (verified against vela/src/core/native-indicators/classics/*).
 */
export function nativeInputs(study: IndicatorInstance): Record<string, number | string | boolean> {
  const s = study.settings as Record<string, unknown>;
  const num = (k: string, d: number): number =>
    typeof s[k] === "number" && Number.isFinite(s[k]) ? (s[k] as number) : d;
  const str = (k: string, d: string): string =>
    typeof s[k] === "string" && s[k].length > 0 ? (s[k] as string) : d;

  switch (study.type) {
    case "ema": {
      const d = DEFAULT_INDICATOR_SETTINGS.ema;
      return {
        maType: velaMaType(str("smoothingType", "ema")),
        length: num("period", d.period),
        source: velaSource(str("source", "close")),
        offset: num("offset", 0),
        color: velaColor(s["color"], s["opacity"]) ?? d.color,
        lineWidth: clampWidth(s["lineWidth"], d.lineWidth),
      };
    }
    case "bb": {
      const d = DEFAULT_INDICATOR_SETTINGS.bb;
      const basis = lineInputs(s["basis"], d.basis);
      const upper = lineInputs(s["upper"], d.upper);
      const lower = lineInputs(s["lower"], d.lower);
      const fill =
        s["backgroundVisible"] === false
          ? velaColor(s["backgroundColor"], 0)
          : velaColor(s["backgroundColor"], s["backgroundOpacity"]);
      return {
        length: num("period", d.period),
        source: velaSource(str("source", "close")),
        mult: num("mult", d.mult),
        offset: num("offset", 0),
        basisColor: basis.color,
        basisWidth: basis.width,
        basisStyle: basis.style,
        upperColor: upper.color,
        upperWidth: upper.width,
        upperStyle: upper.style,
        lowerColor: lower.color,
        lowerWidth: lower.width,
        lowerStyle: lower.style,
        fillColor: fill ?? velaColor(d.backgroundColor, d.backgroundOpacity) ?? d.backgroundColor,
      };
    }
    case "rsi": {
      const d = DEFAULT_INDICATOR_SETTINGS.rsi;
      return {
        length: num("period", d.period),
        source: velaSource(str("source", "close")),
        overbought: num("upperLevel", d.upperLevel),
        oversold: num("lowerLevel", d.lowerLevel),
        color: velaColor(s["color"], s["opacity"]) ?? d.color,
        lineWidth: clampWidth(s["lineWidth"], d.lineWidth),
      };
    }
    case "stoch": {
      const d = DEFAULT_INDICATOR_SETTINGS.stoch;
      const k = lineInputs(s["k"], d.k);
      const dLine = lineInputs(s["d"], d.d);
      const upper = lineInputs(s["upper"], d.upper);
      const middle = lineInputs(s["middle"], d.middle);
      const lower = lineInputs(s["lower"], d.lower);
      const bandLevel = (band: unknown, fallback: number): number => {
        const value = (band ?? {}) as Record<string, unknown>;
        return typeof value["level"] === "number" && Number.isFinite(value["level"])
          ? (value["level"] as number)
          : fallback;
      };
      const bandVisible = (band: unknown): boolean =>
        (band as Record<string, unknown> | undefined)?.["visible"] !== false;
      return {
        kLength: num("length", d.length),
        kSmoothing: num("kSmoothing", d.kSmoothing),
        dLength: num("dSmoothing", d.dSmoothing),
        kColor: k.color,
        kStyle: k.style,
        kVisible: s["kVisible"] !== false,
        dColor: dLine.color,
        dStyle: dLine.style,
        dVisible: s["dVisible"] !== false,
        overbought: bandLevel(s["upper"], d.upper.level),
        overboughtColor: upper.color,
        overboughtStyle: upper.style,
        obVisible: bandVisible(s["upper"]),
        middle: bandLevel(s["middle"], d.middle.level),
        middleColor: middle.color,
        middleStyle: middle.style,
        midVisible: bandVisible(s["middle"]),
        oversold: bandLevel(s["lower"], d.lower.level),
        oversoldColor: lower.color,
        oversoldStyle: lower.style,
        osVisible: bandVisible(s["lower"]),
        fillColor:
          s["backgroundVisible"] === false
            ? (velaColor(s["backgroundColor"], 0) ?? d.backgroundColor)
            : (velaColor(s["backgroundColor"], s["backgroundOpacity"]) ?? d.backgroundColor),
      };
    }
    case "atr": {
      const d = DEFAULT_INDICATOR_SETTINGS.atr;
      return {
        length: num("period", d.period),
        color: velaColor(s["color"], s["opacity"]) ?? d.color,
      };
    }
    case "adx": {
      const d = DEFAULT_INDICATOR_SETTINGS.adx;
      return {
        diLength: num("period", d.period),
        adxLength: num("period", d.period),
        color: velaColor(s["color"], s["opacity"]) ?? d.color,
        showMidline: s["showMidline"] !== false,
      };
    }
    case "vwap": {
      const d = DEFAULT_INDICATOR_SETTINGS.vwap;
      const color = velaColor(s["color"], s["opacity"]) ?? d.color;
      return {
        anchor: velaVwapAnchor(str("anchorPeriod", "session")),
        source: velaSource(str("source", "hlc3")),
        ...(color ? { bullColor: color, bearColor: color } : {}),
        hideDwm: s["hideOn1DOrAbove"] !== false,
      };
    }
    default:
      return {};
  }
}

// ---------------------------------------------------------------------------
// Vela inputs → MAWS study settings (reverse mapping)
// ---------------------------------------------------------------------------

/** Inverse of `velaMaType`. */
const MA_BACK: Record<string, string> = {
  SMA: "sma",
  EMA: "ema",
  WMA: "wma",
  "RMA (SMMA)": "smma",
};

/** One Vela line-input trio → a complete MAWS `IndicatorLineStyleSettings`. */
function reverseLine(
  inputs: Record<string, unknown>,
  keys: { color: string; width?: string; style?: string },
  fallback: { color: string; opacity: number; lineWidth: number; lineStyle: string },
): Record<string, unknown> {
  const color = mawsColor(inputs[keys.color]);
  const widthKey = keys.width ?? "";
  const width = typeof inputs[widthKey] === "number" ? clampWidth(inputs[widthKey]) : fallback.lineWidth;
  const style = keys.style ? mawsLineStyle(inputs[keys.style]) ?? fallback.lineStyle : fallback.lineStyle;
  return {
    color: color.color ?? fallback.color,
    opacity: color.opacity ?? fallback.opacity,
    lineWidth: width,
    lineStyle: style,
  };
}

/**
 * Translate a managed handle's live Vela inputs back into MAWS study-setting
 * keys — the inverse of `nativeInputs`. Only keys MAWS owns are mapped;
 * Vela-side extras (colors MAWS doesn't model) stay with the handle.
 *
 * Used to persist edits made in Vela's in-chart indicator dialog: `pane.studies`
 * is what every chart remount (refresh, timeframe/symbol change) re-seeds from,
 * so a Vela-only edit would otherwise vanish on the next rebuild.
 */
export function velaInputsToStudySettings(
  type: string,
  inputs: Record<string, unknown>,
): Record<string, unknown> {
  const num = (k: string): number | undefined =>
    typeof inputs[k] === "number" && Number.isFinite(inputs[k])
      ? (inputs[k] as number)
      : undefined;
  const str = (k: string): string | undefined =>
    typeof inputs[k] === "string" && inputs[k] !== "" ? (inputs[k] as string) : undefined;
  const out: Record<string, unknown> = {};
  const put = (key: string, v: unknown): void => {
    if (v !== undefined) out[key] = v;
  };

  switch (type) {
    case "ema": {
      const d = DEFAULT_INDICATOR_SETTINGS.ema;
      const color = mawsColor(inputs["color"]);
      put("period", num("length"));
      put("smoothingType", MA_BACK[str("maType") ?? ""]);
      put("source", str("source")?.toLowerCase());
      put("offset", num("offset"));
      put("color", color.color);
      put("opacity", color.opacity);
      put("lineWidth", num("lineWidth") === undefined ? undefined : clampWidth(inputs["lineWidth"], d.lineWidth));
      break;
    }
    case "bb": {
      const d = DEFAULT_INDICATOR_SETTINGS.bb;
      put("period", num("length"));
      put("source", str("source")?.toLowerCase());
      put("mult", num("mult"));
      put("offset", num("offset"));
      put("basis", reverseLine(inputs, { color: "basisColor", width: "basisWidth", style: "basisStyle" }, d.basis));
      put("upper", reverseLine(inputs, { color: "upperColor", width: "upperWidth", style: "upperStyle" }, d.upper));
      put("lower", reverseLine(inputs, { color: "lowerColor", width: "lowerWidth", style: "lowerStyle" }, d.lower));
      const fill = mawsColor(inputs["fillColor"]);
      put("backgroundColor", fill.color);
      put("backgroundOpacity", fill.opacity);
      if (fill.opacity !== undefined) put("backgroundVisible", fill.opacity > 0);
      break;
    }
    case "rsi": {
      const color = mawsColor(inputs["color"]);
      put("period", num("length"));
      put("source", str("source")?.toLowerCase());
      put("upperLevel", num("overbought"));
      put("lowerLevel", num("oversold"));
      put("color", color.color);
      put("opacity", color.opacity);
      put("lineWidth", num("lineWidth") === undefined ? undefined : clampWidth(inputs["lineWidth"]));
      break;
    }
    case "stoch": {
      const d = DEFAULT_INDICATOR_SETTINGS.stoch;
      put("length", num("kLength"));
      put("kSmoothing", num("kSmoothing"));
      put("dSmoothing", num("dLength"));
      put("k", reverseLine(inputs, { color: "kColor", style: "kStyle" }, d.k));
      put("d", reverseLine(inputs, { color: "dColor", style: "dStyle" }, d.d));
      put("kVisible", inputs["kVisible"] as boolean | undefined);
      put("dVisible", inputs["dVisible"] as boolean | undefined);
      const band = (
        colorKey: string,
        styleKey: string,
        levelKey: string,
        visibleKey: string,
        fallback: typeof d.upper,
      ): Record<string, unknown> => ({
        ...reverseLine(inputs, { color: colorKey, style: styleKey }, fallback),
        level: typeof inputs[levelKey] === "number" ? inputs[levelKey] : fallback.level,
        visible: inputs[visibleKey] === undefined ? fallback.visible : inputs[visibleKey] !== false,
      });
      put("upper", band("overboughtColor", "overboughtStyle", "overbought", "obVisible", d.upper));
      put("middle", band("middleColor", "middleStyle", "middle", "midVisible", d.middle));
      put("lower", band("oversoldColor", "oversoldStyle", "oversold", "osVisible", d.lower));
      const fill = mawsColor(inputs["fillColor"]);
      put("backgroundColor", fill.color);
      put("backgroundOpacity", fill.opacity);
      if (fill.opacity !== undefined) put("backgroundVisible", fill.opacity > 0);
      break;
    }
    case "atr": {
      const color = mawsColor(inputs["color"]);
      put("period", num("length"));
      put("color", color.color);
      put("opacity", color.opacity);
      put("lineWidth", num("lineWidth") === undefined ? undefined : clampWidth(inputs["lineWidth"]));
      break;
    }
    case "adx": {
      const color = mawsColor(inputs["color"]);
      put("period", num("diLength") ?? num("adxLength"));
      put("color", color.color);
      put("opacity", color.opacity);
      put("lineWidth", num("lineWidth") === undefined ? undefined : clampWidth(inputs["lineWidth"]));
      put("showMidline", inputs["showMidline"] as boolean | undefined);
      break;
    }
    case "vwap": {
      const color = mawsColor(inputs["bullColor"] ?? inputs["color"]);
      put("anchorPeriod", str("anchor")?.toLowerCase());
      put("source", str("source")?.toLowerCase());
      put("color", color.color);
      put("opacity", color.opacity);
      put("hideOn1DOrAbove", inputs["hideDwm"] as boolean | undefined);
      break;
    }
    default:
      break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// History gate
// ---------------------------------------------------------------------------

/**
 * PineTS cannot execute against an EMPTY bar array (it throws
 * "Cannot read properties of undefined (reading 'openTime')" and the live
 * session dies without recovering), so adding an indicator must wait until the
 * chart has painted its first history. `getVisibleRange()` is the public
 * "bars are painted" signal. Otherwise wait for `load:end` — noting that Vela
 * fires it even when a load ended with ZERO bars, so the bar count must be
 * checked and a bar-less load must not resolve the gate.
 */
function waitForBars(chart: Vela, timeoutMs = 20_000): Promise<void> {
  if (chart.getVisibleRange() != null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      // getVisibleRange() is non-null only once real bars are painted; a
      // bar-less load:end must not release the gate.
      if (chart.getVisibleRange() == null) return;
      done = true;
      off();
      clearTimeout(timer);
      resolve();
    };
    const off = chart.on("load:end", finish);
    const timer = setTimeout(finish, timeoutMs);
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Recover from a dead indicator session.
 *
 * A streaming engine can still lose its session at runtime (its live updater
 * crashes and the handle never recovers on its own), which surfaces as
 * `indicator:error` with no model ever following. The bridge's job is to keep
 * the chart usable: drop the dead handle and re-mount the script once the
 * chart has bars again. Bounded per id so a genuinely broken script cannot
 * loop forever.
 */
function watchIndicatorErrors(chart: Vela): void {
  if (errorWatch.has(chart)) return;
  const attempts = new Map<string, number>();
  const off = chart.on("indicator:error", ({ id }) => {
    if (!id.startsWith(MANAGED_PREFIX)) return;
    const tries = attempts.get(id) ?? 0;
    if (tries >= 3) return;
    attempts.set(id, tries + 1);
    const studies = latestStudies.get(chart);
    if (!studies) return;
    idsOf(chart).delete(id);
    try {
      chart.indicators().find((h) => h.id === id)?.remove();
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      void syncVelaIndicators(chart, studies);
    }, 250);
  });
  errorWatch.set(chart, { off, attempts });
}

function idsOf(chart: Vela): Set<string> {
  let set = managed.get(chart);
  if (!set) {
    set = new Set<string>();
    managed.set(chart, set);
  }
  return set;
}

function reverseOf(chart: Vela): Map<string, string> {
  let map = handleToStudy.get(chart);
  if (!map) {
    map = new Map<string, string>();
    handleToStudy.set(chart, map);
  }
  return map;
}

/** Whether `id` is a handle the MAWS bridge mounted (a persisted store study). */
export function isManagedHandle(chart: Vela, id: string): boolean {
  return idsOf(chart).has(id);
}

/** Whether `id` looks like a managed handle by its prefix, even after it has
 *  been removed from the live set (useful in indicator:removed handlers). */
export function isManagedId(id: string): boolean {
  return id.startsWith(MANAGED_PREFIX);
}

/** Extract the store study id from a managed handle id (`maws-<studyId>`). */
export function studyIdFromManagedId(id: string): string {
  return id.slice(MANAGED_PREFIX.length);
}

/** Look up the MAWS study id for a Vela handle id (reverse map).
 *  Returns null when the handle was not mounted by this bridge. */
export function studyIdForHandle(chart: Vela, handleId: string): string | null {
  return reverseOf(chart).get(handleId) ?? null;
}

/**
 * Take over a native this session did not mount.
 *
 * A cell restores its persisted indicator ledger BEFORE this bridge runs, so last
 * session's managed handle is already on the chart under an id nobody tracked. Adding
 * "the" handle for the study would stack a second identical series on every reload —
 * adopt the restored one (pushing the store's inputs onto it) instead.
 */
function adoptRestored(
  chart: Vela,
  nativeType: string,
  current: Set<string>,
  study: IndicatorInstance,
): boolean {
  const reverse = reverseOf(chart);
  const orphan = chart
    .indicators()
    .find((h) => h.nativeType === nativeType && !current.has(h.id) && !reverse.has(h.id));
  if (!orphan) return false;
  current.add(orphan.id);
  reverse.set(orphan.id, study.id);
  try {
    const wanted = nativeInputs(study);
    const live = orphan.inputValues() as Record<string, unknown>;
    if (Object.entries(wanted).some(([k, v]) => live[k] !== v)) orphan.setInputs(wanted);
  } catch {
    /* handle without the inputs seam — it still carries the study's last settings */
  }
  return true;
}

/**
 * Collapse the duplicate natives older sessions left behind.
 *
 * Charts that hit the reload-duplication bug carry the same study native many times
 * over, as untracked handles (each is a full-series recompute per frame). A stray
 * that is an EXACT copy of the handle this bridge owns for that type is removed;
 * a second copy with different settings is the user's and stays.
 */
function pruneStrayDuplicates(chart: Vela): void {
  const reverse = reverseOf(chart);
  // A copy: removal splices the live array, and iterating that would skip entries.
  const handles = [...chart.indicators()];
  const owned = new Map<string, (typeof handles)[number]>();
  for (const h of handles) {
    if (h.nativeType !== undefined && reverse.has(h.id)) owned.set(h.nativeType, h);
  }
  for (const h of handles) {
    const twin = h.nativeType !== undefined ? owned.get(h.nativeType) : undefined;
    if (!twin || twin.id === h.id) continue;
    try {
      // A stray restored before a mapping expansion can lack the newer keys the
      // owned twin just received; treat a matching subset as the same copy.
      const stray = h.inputValues() as Record<string, unknown>;
      const ownedInputs = twin.inputValues() as Record<string, unknown>;
      const same = Object.entries(stray).every(
        ([key, value]) => JSON.stringify(ownedInputs[key]) === JSON.stringify(value),
      );
      if (!same) continue;
      h.remove();
    } catch {
      /* already gone */
    }
  }
}

/**
 * Per-chart queue of reconciliations. Two quick applies (or an apply racing the
 * store subscription) must not interleave their awaits: each runs to completion
 * in call order, so the LAST requested state is the one left mounted.
 */
const syncQueue = new WeakMap<Vela, Promise<void>>();

/**
 * Reconcile the chart's MAWS studies with what is mounted:
 * add new scripts, remove scripts whose study disappeared.
 *
 * Serialized per chart — see {@link syncQueue}.
 */
export function syncVelaIndicators(chart: Vela, studies: IndicatorInstance[]): Promise<void> {
  latestStudies.set(chart, studies);
  const previous = syncQueue.get(chart) ?? Promise.resolve();
  const next = previous.then(() => reconcileIndicators(chart, studies));
  syncQueue.set(chart, next.catch(() => undefined));
  return next;
}

/** Wait for the chart's pending managed-indicator reconciliation (tests/teardown). */
export function whenIndicatorSyncSettles(chart: Vela): Promise<void> {
  return syncQueue.get(chart) ?? Promise.resolve();
}

async function reconcileIndicators(chart: Vela, studies: IndicatorInstance[]): Promise<void> {
  latestStudies.set(chart, studies);
  watchIndicatorErrors(chart);

  // Never mount scripts onto a bar-less chart (PineTS cannot run empty series).
  await waitForBars(chart);

  const desired = new Map<string, IndicatorInstance>();
  for (const study of studies) {
    if (study.hidden) continue;
    // A study whose MAWS settings say `visible: false` is not drawn either — the
    // setting had no consumer before, so templates saved an invisible plot that
    // came back visible on the next apply.
    if ((study.settings as { visible?: boolean }).visible === false) continue;
    if (!NATIVE_SPEC[study.type]) continue;
    desired.set(managedIndicatorId(study.id), study);
  }

  const current = idsOf(chart);
  const reverse = reverseOf(chart);
  const desiredStudyIds = new Set([...desired.values()].map((study) => study.id));
  /** The live handle the bridge mapped to `studyId`, if it still exists. */
  const liveHandleFor = (studyId: string) => {
    for (const [handleId, mapped] of reverse) {
      if (mapped !== studyId) continue;
      const handle = chart.indicators().find((h) => h.id === handleId);
      if (handle) return handle;
    }
    return undefined;
  };
  const forgetStudy = (studyId: string): void => {
    for (const [handleId, mapped] of [...reverse]) {
      if (mapped !== studyId) continue;
      reverse.delete(handleId);
      current.delete(handleId);
    }
  };

  // Remove studies that are gone (or now hidden).
  for (const [handleId, studyId] of [...reverse]) {
    if (desiredStudyIds.has(studyId)) continue;
    reverse.delete(handleId);
    current.delete(handleId);
    try {
      chart.indicators().find((h) => h.id === handleId)?.remove();
    } catch {
      /* already torn down */
    }
  }

  // Add newly enabled studies as Vela natives (no scripting engine).
  let failed = false;
  for (const [id, study] of desired) {
    const mounted = liveHandleFor(study.id);
    if (mounted) {
      // Already mounted: push changed inputs so an edit made on either surface
      // (MAWS settings modal → store, or Vela's in-chart dialog → write-back)
      // reaches the live handle without a remove/re-add cycle. Compare only
      // the keys MAWS owns so Vela-side extras don't oscillate.
      try {
        const wanted = nativeInputs(study);
        const live = mounted.inputValues() as Record<string, unknown>;
        if (Object.entries(wanted).some(([k, v]) => live[k] !== v)) {
          mounted.setInputs(wanted);
        }
      } catch {
        /* handle without the inputs seam — the next remount applies the store state */
      }
      continue;
    }
    // A mapping whose handle is gone (removed outside the bridge) is stale — drop
    // it so the study is re-mounted once instead of on every sync.
    forgetStudy(study.id);
    const nativeType = NATIVE_SPEC[study.type]!;
    // Restored ledger handle for this study? Adopt it rather than duplicating it.
    if (adoptRestored(chart, nativeType, current, study)) continue;
    current.add(id);
    try {
      // addNativeIndicator mints its own registry id; track the returned
      // handle's id so removal below finds the right instance.
      const handle = chart.addNativeIndicator(nativeType, {
        inputs: nativeInputs(study),
      });
      const actualId = handle?.id ?? id;
      if (actualId !== id) {
        current.delete(id);
        current.add(actualId);
      }
      // Map Vela's actual handle id back to the MAWS study id for reverse lookup.
      reverse.set(actualId, study.id);
    } catch (err) {
      current.delete(id);
      failed = true;
      console.warn("[vela-indicators] failed to add native", study.type, err);
    }
  }

  // Heal duplicates carried in from earlier sessions (see `pruneStrayDuplicates`).
  pruneStrayDuplicates(chart);

  // A transient failure (e.g. this sync raced the history load) retries once
  // on the next load completion — a broken script without a reload does not
  // fire `load:end` again, so this is bounded.
  if (failed) {
    const offRetry = chart.on("load:end", () => {
      offRetry();
      void syncVelaIndicators(chart, studies);
    });
  }
}

/** One native's full captured shape, with absent props normalized to `{}`. */
function nativeShape(native: {
  type: string;
  inputs: Record<string, unknown>;
  props?: Record<string, unknown>;
  hidden?: boolean;
}): { type: string; inputs: Record<string, unknown>; props: Record<string, unknown>; hidden: boolean } {
  return {
    type: native.type,
    inputs: native.inputs,
    props: native.props ?? {},
    hidden: Boolean(native.hidden),
  };
}

/**
 * Replace user-managed native indicators on a live chart with the pane's saved
 * set. Returns the types the chart refused, so a caller (a template apply) can
 * tell the user which indicators were left out instead of only logging it.
 */
export function syncPaneNativeIndicators(chart: Vela, natives: PaneNative[]): string[] {
  const skipped: string[] = [];
  const existing = chart.indicators().filter(
    (handle) =>
      handle.nativeType != null &&
      !isManagedHandle(chart, handle.id) &&
      !(typeof handle.id === "string" && isManagedId(handle.id)),
  );
  const current = existing.map((handle) =>
    nativeShape({
      type: handle.nativeType!,
      inputs: handle.inputValues(),
      props: handle.propValues(),
      hidden: !handle.visible,
    }),
  );
  const wanted = natives.map((native) => nativeShape(native));
  if (JSON.stringify(current) === JSON.stringify(wanted)) return skipped;

  // Volume is the workspace's auto-indicator: an entry in the template restores
  // its styling, but its ABSENCE must not remove the chart's volume layer.
  const hasVolume = wanted.some((native) => native.type === "volume");
  for (const handle of existing) {
    if (handle.nativeType === "volume" && !hasVolume) continue;
    try {
      handle.remove();
    } catch (error) {
      console.error(`[vela-indicators] Could not remove native indicator "${handle.nativeType}".`, error);
    }
  }

  for (const native of natives) {
    try {
      const handle = chart.addNativeIndicator(native.type, { inputs: native.inputs });
      if (handle.nativeType !== native.type) {
        console.error(`[vela-indicators] Could not add native indicator "${native.type}".`);
        skipped.push(native.type);
        continue;
      }
      // A single-instance type (volume) can come back as the handle that was
      // already mounted, so push the captured values onto it explicitly.
      if (JSON.stringify(handle.inputValues()) !== JSON.stringify(native.inputs)) {
        handle.setInputs(native.inputs);
      }
      if (native.props && Object.keys(native.props).length > 0 && typeof handle.setProps === "function") {
        if (JSON.stringify(handle.propValues()) !== JSON.stringify(native.props)) {
          handle.setProps(native.props);
        }
      }
      handle.setVisible(!native.hidden);
    } catch (error) {
      console.error(`[vela-indicators] Could not add native indicator "${native.type}".`, error);
      skipped.push(native.type);
    }
  }
  return skipped;
}

/** Remove every indicator this bridge mounted (chart teardown). */
export function removeManagedIndicators(chart: Vela): void {
  const watch = errorWatch.get(chart);
  if (watch) {
    watch.off();
    errorWatch.delete(chart);
  }
  latestStudies.delete(chart);
  handleToStudy.delete(chart);
  const current = idsOf(chart);
  for (const id of current) {
    try {
      chart.indicators().find((h) => h.id === id)?.remove();
    } catch {
      /* ignore */
    }
  }
  current.clear();
}
