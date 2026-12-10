/**
 * The Volume Heat legend: a low→high colour bar with the volume values at its
 * ends, drawn from the same ramp and the same per-step alphas as the cells.
 *
 * Colour alone is never the signal: the ends carry numbers and the caption says
 * what the numbers are. The caption is also where the approximation is stated,
 * so a screenshot of the chart is self-describing.
 */
import { formatHeatVolume, type HeatRampId } from "./model";
import { heatPaintSteps, type ThemeColors, HEAT_RAMP_STEPS } from "./ramp";

export type HeatLegendStep = {
  /** The step's visible colour (stop composited at its own alpha). */
  color: string;
  /** Lowest normalised value the step covers (0–1). */
  from: number;
  /** Highest normalised value the step covers (0–1). */
  to: number;
};

export type HeatLegendModel = {
  title: string;
  note: string;
  steps: HeatLegendStep[];
  /** Cell-volume label at the cold end. */
  low: string;
  /** Cell-volume label at the hot end (the percentile cap). */
  high: string;
  /** Extra line when the top step is a clip rather than a maximum. */
  clip: string | null;
};

export type HeatLegendInput = {
  theme: ThemeColors;
  ramp: HeatRampId;
  /** Opacity ceiling actually usable in this palette. */
  opacity: number;
  /** Smallest non-empty cell volume in the visible run. */
  minCell: number;
  /** Raw cell volume at the normalisation cap (the percentile). */
  capCell: number;
  percentile: number;
  logScale: boolean;
  steps?: number;
};

/** The legend a given ramp + palette produces. */
export function heatLegendModel(input: HeatLegendInput): HeatLegendModel {
  const steps = Math.max(1, Math.trunc(input.steps ?? HEAT_RAMP_STEPS));
  const colors = heatPaintSteps(input.theme, input.ramp, input.opacity, steps);
  const low = formatHeatVolume(input.minCell);
  const high = formatHeatVolume(input.capCell);
  return {
    title: "Vol heat",
    note: "approximation from candle volume",
    steps: colors.map((color, i) => ({ color, from: i / steps, to: (i + 1) / steps })),
    low,
    high,
    clip:
      input.logScale || input.percentile < 100
        ? `${high} = p${Math.round(input.percentile)}${input.logScale ? " (log)" : ""}`
        : null,
  };
}
