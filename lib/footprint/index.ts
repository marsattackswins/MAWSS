/**
 * Footprint chart type — registration entry point.
 *
 * Imported once for its side effect by `components/charts/VelaWorkspaceHost`, the
 * one client component that mounts charts, next to the MAWS native indicators and
 * Volume Heat — so the chart type and its renderer layer exist before any chart
 * mounts. Nothing here touches `lib/charting`: the type rides the public
 * `registerChartType` / `registerRendererLayer` seams.
 *
 * Display only: registering a type never creates a socket. The engine starts
 * only when the style is selected on a chart (EngineOrchestrator) and stops when
 * it is left.
 */
import { chartType, chartTypes, registerChartType } from "@/lib/charting";
import { FootprintEngine, noteDev } from "./engine";
import { registerFootprintLayer } from "./layer";

/** The price-style id, also the renderer-layer id and the data channel name. */
export const FOOTPRINT_STYLE_ID = "footprint";

export function registerFootprintChartType(): void {
  registerChartType({
    id: FOOTPRINT_STYLE_ID,
    label: "Footprint",
    // The candle stays: it is the bar's own outline and wick under the grid.
    basePainting: "candles",
    dataEngine: () => {
      noteDev("factory");
      return new FootprintEngine();
    },
    settings: {
      title: "Footprint",
      rows: [
        {
          kind: "select",
          key: "mode",
          label: "Mode",
          defval: "split",
          options: [
            ["split", "Split (sell / buy)"],
            ["delta", "Delta"],
            ["total", "Total volume"],
          ],
        },
        {
          kind: "select",
          key: "lod",
          label: "Detail",
          defval: "auto",
          options: [
            ["auto", "Auto"],
            ["text", "Text"],
            ["blocks", "Blocks"],
            ["candle", "Candle only"],
          ],
        },
        {
          kind: "select",
          key: "view",
          label: "View",
          defval: "columns",
          options: [
            ["columns", "Columns"],
            ["cluster", "Cluster"],
            ["ladder", "Ladder"],
          ],
        },
        { kind: "number", key: "maxTextDraws", label: "Text cells per frame", defval: 480 },
        { kind: "number", key: "minPrint", label: "Minimum print (base)", defval: 0 },
        { kind: "number", key: "rowSize", label: "Row size (x base, 0 = auto)", defval: 0 },
      ],
    },
  });
  registerFootprintLayer();
}

// Register at IMPORT time, exactly like the Volume Heat layer: a renderer only
// instantiates the layers that already exist when it mounts, so a registration
// that waits for a caller would silently never draw. The app shell is the only
// importer, so no unit suite pulls this module (and the chart seam it needs)
// into an unrelated test.
registerFootprintChartType();

// Dev-only, read-only probe (same pattern as `window.__mawsOrderflow`): the e2e
// run must tell whether the type is registered, separately from whether the
// style is selected.
if (typeof window !== "undefined" && process.env.NODE_ENV !== "production") {
  const w = window as unknown as {
    __mawsFootprintType?: () => { registered: boolean; settings: boolean; ids: string[] };
  };
  w.__mawsFootprintType = () => {
    const def = chartType(FOOTPRINT_STYLE_ID);
    return {
      registered: def != null,
      settings: def?.settings != null,
      ids: chartTypes().map((t) => t.id),
    };
  };
}

export { FootprintEngine } from "./engine";
export { FootprintModel } from "./model";
export type { FootprintLayerData, FootprintSettings } from "./settings";
