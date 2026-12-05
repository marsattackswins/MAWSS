/**
 * Volume Heat — registration entry point.
 *
 * Imported once by the Vela workspace host (next to the MAWS native
 * indicators), so both the indicator type and its renderer layer exist before
 * any chart mounts. The indicator appears in the existing indicator picker as
 * "Volume Heat"; the layer is its drawing surface.
 */
import { registerVolumeHeatIndicator } from "./indicator";
import { registerVolumeHeatLayer } from "./layer";

registerVolumeHeatIndicator();
registerVolumeHeatLayer();

export { HEAT_DEFAULTS, HEAT_OPACITY_CAP } from "./model";
export type { HeatLayerData } from "./layer-data";
export type { HeatMode, HeatRampId, HeatScale, HeatSettings } from "./model";
