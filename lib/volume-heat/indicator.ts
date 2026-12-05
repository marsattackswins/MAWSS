/**
 * Volume Heat — the native indicator behind the heat overlay.
 *
 * It is a BUILT-IN indicator: it appears in the existing indicator picker as
 * "Volume Heat" (lib/vela-indicator-catalog.ts) and rides Vela's own legend row,
 * settings dialog and persistence, exactly like Order Blocks does. There is no
 * new topbar button.
 *
 * The instance computes nothing itself: the visible grid is built (and cached)
 * by the renderer layer, which already receives the chart's bars, the viewport
 * coordinates and the theme every frame. This indicator's job is presence plus
 * the settings payload, pushed to the layer channel named after the type
 * (`RendererLayerArgs.data`).
 *
 * Everything drawn is an approximation from candle volume — never a tape.
 */
import {
  legendSettingsInput,
  legendValuesInput,
  registerNativeIndicator,
  scaleLabelsInput,
} from "@/lib/charting";
import type {
  InputSchema,
  InputValue,
  NativeIndicator,
  NativeIndicatorContext,
  NativeIndicatorDescriptor,
} from "@/lib/charting";
import type { HeatLayerData } from "./layer-data";
import type { HeatMode, HeatRampId } from "./model";

type Inputs = Record<string, InputValue>;

const MODES: HeatMode[] = ["grid", "price", "bar"];
const MODE_LABELS: Record<string, HeatMode> = {
  "Grid heat": "grid",
  "Price heat": "price",
  "Bar heat": "bar",
};
const RAMP_LABELS: Record<string, HeatRampId> = {
  Accent: "accent",
  Bull: "bull",
  Bear: "bear",
};

function toMode(value: InputValue | undefined): HeatMode {
  const key = typeof value === "string" ? value : "Grid heat";
  return MODE_LABELS[key] ?? "grid";
}

function toRamp(value: InputValue | undefined): HeatRampId {
  const key = typeof value === "string" ? value : "Accent";
  return RAMP_LABELS[key] ?? "accent";
}

function num(inputs: Inputs, key: string, fallback: number): number {
  const value = inputs[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function bool(inputs: Inputs, key: string, fallback: boolean): boolean {
  const value = inputs[key];
  return typeof value === "boolean" ? value : fallback;
}

/** The payload the layer consumes. Kept in one function so tests can compare it. */
export function heatLayerDataFromInputs(inputs: Inputs): HeatLayerData {
  return {
    kind: "volume-heat",
    mode: toMode(inputs.mode),
    intensity: num(inputs, "intensity", 100),
    opacity: num(inputs, "opacity", 22),
    percentile: num(inputs, "percentile", 95),
    logScale: bool(inputs, "logScale", false),
    cellSize: num(inputs, "cellSize", 0),
    ramp: toRamp(inputs.ramp),
  };
}

class VolumeHeatIndicator implements NativeIndicator {
  private ctx: NativeIndicatorContext | null = null;
  private inputs: Inputs = {};

  start(ctx: NativeIndicatorContext, inputs: Inputs): void {
    this.ctx = ctx;
    this.inputs = inputs;
    this.push();
  }

  onBars(): void {
    // The layer reads `args.bars` itself; nothing to recompute here, but keeping
    // the channel warm after a remount costs one message.
    this.push();
  }

  onViewport(): void {
    // Pan/zoom is the layer's business (it owns the bitmap cache).
  }

  setInputs(inputs: Inputs): void {
    this.inputs = inputs;
    if (!this.ctx) return;
    this.push();
  }

  suspend(): void {}

  resume(): void {
    this.push();
  }

  stop(): void {
    this.ctx = null;
  }

  private push(): void {
    this.ctx?.pushData(heatLayerDataFromInputs(this.inputs));
  }
}

const HEAT_INPUTS: InputSchema[] = [
  {
    key: "mode",
    title: "Mode",
    type: "string",
    defval: "Grid heat",
    options: [...MODES.map((mode) => Object.keys(MODE_LABELS).find((k) => MODE_LABELS[k] === mode)!)],
    legend: true,
    tooltip: "Grid heat draws time × price cells behind the candles; Price heat sums the visible range by price; Bar heat tints each bar by its own volume.",
  },
  { key: "intensity", title: "Intensity %", type: "int", defval: 100, min: 0, max: 100, step: 1, tooltip: "How strongly the busiest cells read." },
  { key: "opacity", title: "Opacity %", type: "int", defval: 22, min: 0, max: 35, step: 1, tooltip: "Hard-capped at 35% so candles, the last-price line, the crosshair and drawings stay legible." },
  { key: "ramp", title: "Ramp", type: "string", defval: "Accent", options: ["Accent", "Bull", "Bear"], tooltip: "Single-hue sequential ramp derived from the theme; colour is never the only signal." },
  { key: "percentile", title: "Normalize Percentile", type: "int", defval: 95, min: 50, max: 100, step: 1, tooltip: "Cells are scaled against this percentile, so one outlier bar cannot flatten the rest." },
  { key: "logScale", title: "Log Scale", type: "bool", defval: false, tooltip: "Normalize with log1p; useful when a few bars dwarf the rest." },
  { key: "cellSize", title: "Grid Cell Size (px, 0 = auto)", type: "int", defval: 0, min: 0, max: 40, step: 1 },
  legendSettingsInput(),
  legendValuesInput(),
  scaleLabelsInput(),
];

const volumeHeatDescriptor: NativeIndicatorDescriptor = {
  type: "volume-heat",
  title: "Volume Heat",
  shortTitle: "Volume Heat",
  paneHint: "price",
  overlay: true,
  inputsSchema: () => [...HEAT_INPUTS],
  defaultInputs: () => Object.fromEntries(HEAT_INPUTS.map((input) => [input.key, input.defval])),
  create: () => new VolumeHeatIndicator(),
};

/** Register once (idempotent per type) — called from lib/volume-heat/index.ts. */
export function registerVolumeHeatIndicator(): void {
  registerNativeIndicator(volumeHeatDescriptor);
}
