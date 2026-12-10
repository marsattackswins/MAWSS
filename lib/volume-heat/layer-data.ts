/**
 * The payload the Volume Heat layer paints.
 *
 * Kept in its own tiny module so the indicator, the layer and the tests share
 * one shape without importing each other (the indicator must not pull in the
 * renderer, and the layer must not pull in the indicator registry).
 */
import type { HeatMode, HeatRampId } from "./model";

export type HeatLayerData = {
  kind: "volume-heat";
  mode: HeatMode;
  intensity: number;
  opacity: number;
  percentile: number;
  logScale: boolean;
  stretch: number;
  cellSize: number;
  ramp: HeatRampId;
};
