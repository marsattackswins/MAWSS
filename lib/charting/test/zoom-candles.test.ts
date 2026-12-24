import { describe, it, expect } from 'vitest';
import {
    ZOOM_CANDLE_MIN_PITCH,
    zoomBucketMs,
    zoomCandleRange,
    ZOOM_CANDLE_LADDER_MS,
    ZOOM_CANDLE_HYSTERESIS,
    buildZoomCandles,
    sliceZoomCandles,
    zoomCandleAt,
    zoomCandleCenter,
    latestZoomCandle,
    zoomCandleLabel,
} from '../renderers/native/core/zoom-candles';
import type { OHLCV } from '../core/model/ohlcv';

const MIN = 60_000;

function bar(minute: number, open: number, high: number, low: number, close: number, volume = 10): OHLCV {
    return { time: minute * MIN, open, high, low, close, volume };
}

describe('zoomBucketMs', () => {
    it('keeps the base interval while candles keep a body', () => {
        expect(zoomBucketMs(MIN, 8)).toBe(MIN);
        expect(zoomBucketMs(MIN, ZOOM_CANDLE_MIN_PITCH)).toBe(MIN);
    });

    it('steps a 1m chart to 5m, then 15m, then 30m as it zooms out', () => {
        expect(zoomBucketMs(MIN, 4.4)).toBe(5 * MIN); // first step at 4.5 px base spacing
        expect(zoomBucketMs(MIN, 1.2)).toBe(5 * MIN); // 5m pitch 6
        expect(zoomBucketMs(MIN, 1.19)).toBe(15 * MIN); // 5m pitch 5.95 < 6 → 15m pitch 17.85
        expect(zoomBucketMs(MIN, 0.4)).toBe(15 * MIN); // 15m pitch 6
        expect(zoomBucketMs(MIN, 0.39)).toBe(30 * MIN); // 15m pitch 5.85 < 6 → 30m pitch 11.7
        expect(zoomBucketMs(MIN, 0.2)).toBe(30 * MIN); // 30m pitch 6
        expect(zoomBucketMs(MIN, 0.19)).toBe(60 * MIN); // 30m pitch 5.7 < 6 → 1h pitch 11.4
        expect(zoomBucketMs(MIN, 0.1)).toBe(60 * MIN); // 1h pitch 6
        expect(zoomBucketMs(MIN, 0.09)).toBe(240 * MIN); // 1h pitch 5.4 < 6 → 4h (no 2h rung)
        expect(zoomBucketMs(MIN, 0.025)).toBe(240 * MIN); // 4h pitch 6
        expect(zoomBucketMs(MIN, 0.02)).toBe(1440 * MIN); // 4h pitch 4.8 < 6 → 1D (skips 6h/12h)
        expect(zoomBucketMs(MIN, 0.004)).toBe(10_080 * MIN); // 1D pitch 5.76 < 6 → 1W
    });

    it('uses only the requested zoom-out ladder: 5m, 15m, 30m, 1h, 4h, 1D, 1W, 1M', () => {
        const coarser = ZOOM_CANDLE_LADDER_MS.filter((ms) => ms > MIN).map((ms) => ms / MIN);
        expect(coarser).toEqual([5, 15, 30, 60, 240, 1440, 10_080, 43_200]);
    });

    it('only uses whole multiples of the base interval', () => {
        expect(zoomBucketMs(3 * MIN, 1.9)).toBe(15 * MIN); // 5m / 3m is not whole; 15m / 3m = 5 → pitch 9.5
        expect(zoomBucketMs(5 * MIN, 1.6)).toBe(30 * MIN); // 30m / 5m = 6 → pitch 9.6
        expect(zoomBucketMs(0, 1)).toBe(0);
    });

    it('holds a timeframe while zooming in until spacing clears the hysteresis band', () => {
        const h = ZOOM_CANDLE_HYSTERESIS;
        // Zooming IN from 15m: the stateless switch to 5m would fire at 1.2 px, but the
        // held 15m stays until 1.2 × (1 + h).
        expect(zoomBucketMs(MIN, 1.3, undefined, undefined, 15 * MIN, h)).toBe(15 * MIN);
        expect(zoomBucketMs(MIN, 1.2 * (1 + h) + 0.01, undefined, undefined, 15 * MIN, h)).toBe(5 * MIN);
        // Back to base: 5m held until 4.5 × (1 + h), not 4.5 px.
        expect(zoomBucketMs(MIN, 4.7, undefined, undefined, 5 * MIN, h)).toBe(5 * MIN);
        expect(zoomBucketMs(MIN, 4.5 * (1 + h) + 0.01, undefined, undefined, 5 * MIN, h)).toBe(MIN);
        // Zooming OUT never waits: a finer held bucket hands over immediately.
        expect(zoomBucketMs(MIN, 1.1, undefined, undefined, 5 * MIN, h)).toBe(15 * MIN);
        expect(zoomBucketMs(MIN, 4.4, undefined, undefined, MIN, h)).toBe(5 * MIN);
    });
});

describe('zoomCandleRange', () => {
    it('returns the full high/low range of the displayed buckets (including padded edges)', () => {
        const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, 101 + i, 99 - i, 100 + i, 1));
        const candles = buildZoomCandles(bars, 14, 16, 15 * MIN, MIN);
        expect(zoomCandleRange(candles)).toEqual({ min: 70, max: 130 });
        expect(zoomCandleRange([])).toBeNull();
    });
});

describe('buildZoomCandles', () => {
    it('combines base bars into wall-clock aligned OHLCV buckets', () => {
        const bars = [
            bar(0, 100, 102, 99, 101, 5),
            bar(1, 101, 104, 100, 103, 6),
            bar(2, 103, 105, 98, 99, 7),
            bar(15, 99, 101, 97, 100, 8),
            bar(16, 100, 110, 99, 108, 9),
        ];
        const candles = buildZoomCandles(bars, 0, bars.length - 1, 15 * MIN, MIN);
        expect(candles).toHaveLength(2);
        expect(candles[0]).toEqual({
            time: 0, first: 0, last: 2, open: 100, high: 105, low: 98, close: 99, volume: 18,
        });
        expect(candles[1]).toEqual({
            time: 15 * MIN, first: 3, last: 4, open: 99, high: 110, low: 97, close: 108, volume: 17,
        });
        expect(zoomCandleCenter(candles[0]!)).toBe(1);
        expect(zoomCandleCenter(candles[1]!)).toBe(3.5);
    });

    it('pads partially visible edge buckets to their full bars', () => {
        const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, 101 + i, 99 - i, 100 + i, 1));
        const candles = buildZoomCandles(bars, 14, 16, 15 * MIN, MIN);
        expect(candles).toHaveLength(2);
        expect(candles[0]!.first).toBe(0); // padded back to the start of the 0–14 bucket
        expect(candles[0]!.last).toBe(14);
        expect(candles[0]!.high).toBe(115);
        expect(candles[0]!.low).toBe(85);
        expect(candles[1]!.first).toBe(15); // padded forward to the end of the 15–29 bucket
        expect(candles[1]!.last).toBe(29);
        expect(candles[1]!.high).toBe(130);
        expect(candles[1]!.low).toBe(70);
    });

    it('returns nothing when the bucket is not coarser than the base', () => {
        const bars = [bar(0, 100, 101, 99, 100)];
        expect(buildZoomCandles(bars, 0, 0, MIN, MIN)).toEqual([]);
    });

    it('slices the aggregated series to the candles covering a visible base range', () => {
        const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, 101, 99, 100));
        const candles = buildZoomCandles(bars, 0, bars.length - 1, 15 * MIN, MIN);
        expect(candles).toHaveLength(2);
        expect(sliceZoomCandles(candles, 0, 14)).toEqual([candles[0]]);
        expect(sliceZoomCandles(candles, 15, 29)).toEqual([candles[1]]);
        expect(sliceZoomCandles(candles, 5, 20)).toEqual(candles); // both edge buckets included whole
        expect(sliceZoomCandles(candles, 30, 40)).toEqual([]);
        expect(sliceZoomCandles(candles, 10, 5)).toEqual([]);
    });
});

describe('zoomCandleAt', () => {
    const candles = buildZoomCandles(
        [bar(0, 100, 101, 99, 100), bar(14, 100, 101, 99, 100), bar(15, 100, 101, 99, 100)],
        0,
        2,
        15 * MIN,
        MIN,
    );

    it('maps base bar indices to their bucket', () => {
        expect(zoomCandleAt(candles, 0)).toBe(0);
        expect(zoomCandleAt(candles, 1)).toBe(0); // 14m bar is index 1
        expect(zoomCandleAt(candles, 2)).toBe(1); // 15m bar is index 2
        expect(zoomCandleAt(candles, 99)).toBe(-1);
    });
});

describe('latestZoomCandle', () => {
    it('builds the partly formed newest bucket', () => {
        const bars = [bar(0, 100, 101, 99, 100), bar(15, 50, 55, 49, 52), bar(16, 52, 60, 51, 59, 3)];
        const candle = latestZoomCandle(bars, 15 * MIN);
        expect(candle).toEqual({
            time: 15 * MIN, first: 1, last: 2, open: 50, high: 60, low: 49, close: 59, volume: 13,
        });
    });
});

describe('zoomCandleLabel', () => {
    it('formats compact interval labels', () => {
        expect(zoomCandleLabel(5 * MIN)).toBe('5m');
        expect(zoomCandleLabel(15 * MIN)).toBe('15m');
        expect(zoomCandleLabel(60 * MIN)).toBe('1h');
        expect(zoomCandleLabel(240 * MIN)).toBe('4h');
        expect(zoomCandleLabel(86_400_000)).toBe('1D');
        expect(zoomCandleLabel(604_800_000)).toBe('1W');
    });
});
