/**
 * Zoomed-out candle aggregation (local change, see lib/charting/README.md).
 *
 * When the base-timeframe candles on a 1m chart get too tight to show bodies on screen,
 * the chart draws coarser time-bucketed candles instead (5m → 15m) while the
 * chart's own timeframe stays 1m. Buckets are wall-clock aligned (floor(time / bucketMs)),
 * combined as standard OHLCV candles, and placed over the center of the base bars they
 * cover. Other timeframes do not aggregate, and 1m zoom-out caps at 15m.
 */
import type { OHLCV } from '../../../core/model/ohlcv';

/** One aggregated candle covering base bars `first..last` (inclusive) of its bucket. */
export interface ZoomCandle {
    /** Bucket open time (epoch ms, aligned to the bucket interval). */
    time: number;
    /** Base bar index of the bucket's first included bar. */
    first: number;
    /** Base bar index of the bucket's last included bar (inclusive). */
    last: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
}

/** What the geometry backends draw instead of the base bars while zoomed out. */
export interface ZoomCandleSeries {
    /** Displayed candle interval (ms). */
    bucketMs: number;
    /** The base timeframe interval (ms). */
    baseIntervalMs: number;
    /** bucketMs / baseIntervalMs — how many base bars one displayed candle spans. */
    factor: number;
    /** The aggregated candles covering the visible range (whole buckets at both edges). */
    candles: ZoomCandle[];
}

/** Only the 1m base timeframe aggregates into coarser candles when zoomed out. */
export const ZOOM_CANDLE_BASE_INTERVAL_MS = 60_000;

/** Highest aggregated candle interval (15m) for a zoomed-out 1m chart. */
export const ZOOM_CANDLE_MAX_BUCKET_MS = 15 * 60_000;

/**
 * Coarser display intervals, shortest first — the zoom-out ladder for 1m candles:
 * 5m → 15m.
 */
export const ZOOM_CANDLE_LADDER_MS: readonly number[] = [
    5 * 60_000,
    15 * 60_000,
];

/**
 * Minimum on-screen pitch (CSS px) the BASE candles keep before the chart steps up a
 * rung — the same threshold below which a candle loses its body (CANDLE_BODY_MIN_SPACING).
 * The base interval is returned unchanged while its candles have bodies to show.
 */
export const ZOOM_CANDLE_MIN_PITCH = 4.5;

/**
 * Minimum on-screen pitch (CSS px) an AGGREGATED candle keeps. Coarser rungs step up as
 * soon as the next interval would still sit at least this far apart, so higher
 * timeframes are reachable without needing thousands of base bars on screen: on a 1m
 * chart 5m → 15m happens at 1.2 px base spacing, 15m → 30m at 0.4 px, 30m → 1h at
 * 0.2 px. Kept at 6 px so each rung holds longer while zooming out and a wheel notch
 * (spacing × ~0.67) still cannot skip past a timeframe in one click.
 */
export const ZOOM_CANDLE_TARGET_PITCH = 6;

/**
 * Symmetric hysteresis band (share of the switch threshold) around each timeframe
 * boundary. Zooming out requires spacing to drop below `threshold * (1 - h)` and
 * zooming back in requires clearing `threshold * (1 + h)`. Kept small (2%) so
 * pinch/subpixel wobble never flickers, while a single scroll notch out and back in
 * cleanly reverts to the finer timeframe without needing an extra scroll.
 */
export const ZOOM_CANDLE_HYSTERESIS = 0.02;

/**
 * Minimum effective bar pitch (CSS px per base bar) allowed when zooming out on a 1m chart.
 * Stops zoom-out once the 15m candles reach `ZOOM_CANDLE_MIN_PITCH` (4.5 px -> 0.3 px/bar).
 * Returns 0 when no zoom-candle floor applies (non-1m charts).
 */
export function zoomCandleMinPitch(baseIntervalMs: number): number {
    if (baseIntervalMs !== ZOOM_CANDLE_BASE_INTERVAL_MS) return 0;
    return ZOOM_CANDLE_MIN_PITCH / (ZOOM_CANDLE_MAX_BUCKET_MS / ZOOM_CANDLE_BASE_INTERVAL_MS);
}

/**
 * The candle interval to DISPLAY at this bar spacing: only active for 1m charts
 * (`baseIntervalMs === ZOOM_CANDLE_BASE_INTERVAL_MS`); all other timeframes return
 * `baseIntervalMs` unchanged. On a 1m chart, returns 1m while candles keep at least
 * `minPitchPx` of pitch, else steps through 5m → 15m (capped at 15m).
 *
 * `currentBucketMs` (the timeframe shown last frame) makes the switch hysteresis-aware:
 * stepping out to a coarser timeframe waits until spacing drops below
 * `threshold * (1 - hysteresis)`, and stepping back in waits until spacing clears
 * `threshold * (1 + hysteresis)`. With the default 0 this is the stateless lookup.
 */
export function zoomBucketMs(
    baseIntervalMs: number,
    barSpacingPx: number,
    minPitchPx = ZOOM_CANDLE_MIN_PITCH,
    targetPitchPx = ZOOM_CANDLE_TARGET_PITCH,
    currentBucketMs = 0,
    hysteresis = 0,
): number {
    if (baseIntervalMs !== ZOOM_CANDLE_BASE_INTERVAL_MS || !(barSpacingPx > 0)) return baseIntervalMs;
    let natural = baseIntervalMs;
    if (barSpacingPx < minPitchPx) {
        let lastCandidate = baseIntervalMs;
        for (const candidate of ZOOM_CANDLE_LADDER_MS) {
            if (candidate <= baseIntervalMs || candidate > ZOOM_CANDLE_MAX_BUCKET_MS) continue;
            const factor = candidate / baseIntervalMs;
            if (Math.abs(factor - Math.round(factor)) > 1e-6) continue;
            lastCandidate = candidate;
            if (factor * barSpacingPx >= targetPitchPx) {
                natural = candidate;
                break;
            }
        }
        if (natural === baseIntervalMs && lastCandidate > baseIntervalMs) {
            natural = lastCandidate;
        }
    }
    if (hysteresis <= 0 || currentBucketMs <= 0 || currentBucketMs === natural) return natural;

    const currentEffective = currentBucketMs <= baseIntervalMs ? baseIntervalMs : currentBucketMs;
    if (currentEffective === natural) return natural;
    const currentFactor = currentEffective / baseIntervalMs;
    const wholeCurrent = currentFactor === 1 || Math.abs(currentFactor - Math.round(currentFactor)) <= 1e-6;
    if (!wholeCurrent) return natural;

    if (natural > currentEffective) {
        // Zooming OUT: hold current until spacing drops below its lower hysteresis bound.
        const outThreshold = currentEffective === baseIntervalMs ? minPitchPx : targetPitchPx / currentFactor;
        if (barSpacingPx >= outThreshold * (1 - hysteresis)) return currentEffective;
    } else {
        // Zooming IN: hold current until spacing clears the finer rung's upper hysteresis bound.
        const naturalFactor = natural / baseIntervalMs;
        const inThreshold = natural === baseIntervalMs ? minPitchPx : targetPitchPx / naturalFactor;
        if (barSpacingPx < inThreshold * (1 + hysteresis)) return currentEffective;
    }
    return natural;
}

/** Min/max of an aggregated candle slice — the price-pane autoscale range at zoom-out. */
export function zoomCandleRange(candles: readonly ZoomCandle[]): { min: number; max: number } | null {
    if (candles.length === 0) return null;
    let min = Infinity;
    let max = -Infinity;
    for (const candle of candles) {
        if (candle.low < min) min = candle.low;
        if (candle.high > max) max = candle.high;
    }
    return min === Infinity || max === -Infinity ? null : { min, max };
}

function bucketStart(time: number, bucketMs: number): number {
    return Math.floor(time / bucketMs) * bucketMs;
}

/**
 * Aggregate base bars `i0..i1` into bucket candles. The range is padded to whole buckets
 * on both sides, so a partially visible edge candle still carries its full open/high/low.
 */
export function buildZoomCandles(
    bars: readonly OHLCV[],
    i0: number,
    i1: number,
    bucketMs: number,
    baseIntervalMs: number,
): ZoomCandle[] {
    const n = bars.length;
    if (n === 0 || !(bucketMs > 0) || !(bucketMs > baseIntervalMs)) return [];
    let a = Math.max(0, Math.min(n - 1, i0));
    let b = Math.max(a, Math.min(n - 1, i1));
    const startKey = bucketStart(bars[a]!.time, bucketMs);
    while (a > 0 && bucketStart(bars[a - 1]!.time, bucketMs) === startKey) a -= 1;
    const endKey = bucketStart(bars[b]!.time, bucketMs);
    while (b < n - 1 && bucketStart(bars[b + 1]!.time, bucketMs) === endKey) b += 1;

    const out: ZoomCandle[] = [];
    let cur: ZoomCandle | null = null;
    let curKey = NaN;
    for (let i = a; i <= b; i += 1) {
        const bar = bars[i];
        if (!bar) continue;
        const key = bucketStart(bar.time, bucketMs);
        if (cur === null || key !== curKey) {
            if (cur) out.push(cur);
            cur = {
                time: key,
                first: i,
                last: i,
                open: bar.open,
                high: bar.high,
                low: bar.low,
                close: bar.close,
                volume: bar.volume,
            };
            curKey = key;
            continue;
        }
        if (bar.high > cur.high) cur.high = bar.high;
        if (bar.low < cur.low) cur.low = bar.low;
        cur.close = bar.close;
        cur.last = i;
        if (bar.volume != null) cur.volume = (cur.volume ?? 0) + bar.volume;
    }
    if (cur) out.push(cur);
    return out;
}

/**
 * The slice of an aggregated series covering base bar indices `i0..i1` (inclusive) — whole
 * bucket candles at both edges, so a partially visible edge candle keeps its full OHLC.
 */
export function sliceZoomCandles(candles: readonly ZoomCandle[], i0: number, i1: number): ZoomCandle[] {
    if (candles.length === 0 || i1 < i0) return [];
    let lo = 0;
    let hi = candles.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (candles[mid]!.last < i0) lo = mid + 1;
        else hi = mid;
    }
    const start = lo;
    lo = 0;
    hi = candles.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (candles[mid]!.first <= i1) lo = mid + 1;
        else hi = mid;
    }
    const end = lo;
    return start < end ? candles.slice(start, end) : [];
}

/** Center of a bucket candle in base logical-index space (where its wick/body sit). */
export function zoomCandleCenter(candle: { first: number; last: number }): number {
    return (candle.first + candle.last) / 2;
}

/** Index of the bucket candle covering base bar index `idx` (binary search), or -1. */
export function zoomCandleAt(candles: readonly ZoomCandle[], idx: number): number {
    let lo = 0;
    let hi = candles.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const c = candles[mid]!;
        if (idx < c.first) hi = mid - 1;
        else if (idx > c.last) lo = mid + 1;
        else return mid;
    }
    return -1;
}

/** The newest bucket candle (including the partly formed one), built from the tail bars. */
export function latestZoomCandle(bars: readonly OHLCV[], bucketMs: number, baseIntervalMs = 0): ZoomCandle | null {
    const n = bars.length;
    if (n === 0 || !(bucketMs > 0)) return null;
    let j = n - 1;
    const key = bucketStart(bars[j]!.time, bucketMs);
    while (j > 0 && bucketStart(bars[j - 1]!.time, bucketMs) === key) j -= 1;
    const out = buildZoomCandles(bars, j, n - 1, bucketMs, baseIntervalMs);
    return out.length > 0 ? out[out.length - 1]! : null;
}

const LABEL_UNITS: ReadonlyArray<[number, string]> = [
    [31_536_000_000, 'Y'],
    [2_592_000_000, 'M'],
    [604_800_000, 'W'],
    [86_400_000, 'D'],
    [3_600_000, 'h'],
    [60_000, 'm'],
    [1_000, 's'],
];

/** Compact interval label for an aggregated candle ("5m", "15m", "1h", "4h", "1D", …). */
export function zoomCandleLabel(ms: number): string {
    if (!(ms > 0)) return '';
    for (const [unit, suffix] of LABEL_UNITS) {
        if (ms % unit === 0 && ms / unit >= 1) return `${ms / unit}${suffix}`;
    }
    return `${Math.round(ms / 60_000)}m`;
}
