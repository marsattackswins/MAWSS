/**
 * Footprint chart type — registration entry point.
 *
 * Imported once by the Vela workspace host, next to the MAWS native indicators
 * and Volume Heat, so the chart type and its renderer layer exist before any
 * chart mounts. Nothing here touches `lib/charting`: the type rides the public
 * `registerChartType` / `registerRendererLayer` seams.
 *
 * Display only: registering a type never creates a socket. The engine starts
 * only when the style is selected on a chart (EngineOrchestrator) and stops when
 * it is left.
 */
import { registerChartType } from "@/lib/charting";
import { FootprintEngine } from "./engine";
import { registerFootprintLayer } from "./layer";

/** The price-style id, also the renderer-layer id and the data channel name. */
export const FOOTPRINT_STYLE_ID = "footprint";

export function registerFootprintChartType(): void {
  registerChartType({
    id: FOOTPRINT_STYLE_ID,
    label: "Footprint",
    // The candle stays: it is the bar's own outline and wick under the grid.
    basePainting: "candles",
    dataEngine: () => new FootprintEngine(),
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
        { kind: "number", key: "maxTextDraws", label: "Text cells per frame", defval: 480 },
        { kind: "number", key: "minPrint", label: "Minimum print (base)", defval: 0 },
        { kind: "number", key: "rowSize", label: "Row size (x base, 0 = auto)", defval: 0 },
      ],
    },
  });
  registerFootprintLayer();
}

export { FootprintEngine } from "./engine";
export { FootprintModel } from "./model";
export type { FootprintLayerData, FootprintSettings } from "./settings";
