// @vitest-environment jsdom
// Zoomed-out candle aggregation in the status line: meta notes the displayed interval
// ("· zoomed out: 15m candles") and the resting readout reads the aggregated candle.
import { describe, it, expect } from 'vitest';
import { Statusline } from '../widget/statusline';
import { fmtPrice, decimalsFor } from '../widget/format';
import type { OHLCV } from '../core/model/ohlcv';

(globalThis as { CSS?: unknown }).CSS ??= { escape: (v: string) => v };

function setup() {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const line = new Statusline(host, 'BINANCE:BTCUSDT');
    let barCb: ((b: OHLCV) => void) | null = null;
    let viewportCb: (() => void) | null = null;
    const zoom: { info: { bucketMs: number; label: string | null; lastBar: OHLCV | null } } = {
        info: {
            bucketMs: 15 * 60_000,
            label: '15m',
            lastBar: { time: 900_000, open: 10, high: 20, low: 5, close: 15, volume: 3 },
        },
    };
    const chart = {
        on: (event: string, cb: (b: OHLCV) => void) => {
            if (event === 'bar') barCb = cb;
            return () => {};
        },
        replay: { state: { active: false } },
        renderer: {
            onCrosshairMove: () => () => {},
            onViewportChange: (cb: () => void) => {
                viewportCb = cb;
                return () => {};
            },
            zoomCandles: () => zoom.info,
        },
    };
    line.setMeta('1', 'binance');
    line.onChart(chart as never);
    return {
        line,
        zoom,
        meta: () => line.el.querySelector('.vela-sl-meta')!.textContent,
        ohlc: () => line.el.querySelector('.vela-sl-ohlc')!.textContent ?? '',
        pushBar(bar: OHLCV) {
            barCb?.(bar);
        },
        viewportChanged() {
            viewportCb?.();
        },
    };
}

describe('Statusline zoomed-out candles', () => {
    it('notes the aggregated interval and reads the aggregated candle', () => {
        const { line, meta, ohlc, pushBar, zoom, viewportChanged } = setup();
        expect(meta()).toBe('· BINANCE · 1m · zoomed out: 15m candles');
        expect(ohlc()).toContain(fmtPrice(15, decimalsFor(15)));

        // A base bar tick must not overwrite the aggregated resting readout while zoomed out.
        pushBar({ time: 60_000, open: 999, high: 1000, low: 998, close: 999, volume: 1 });
        expect(ohlc()).toContain(fmtPrice(15, decimalsFor(15)));

        // Zoomed back in: the note leaves and the base bar readout returns.
        zoom.info = { bucketMs: 60_000, label: null, lastBar: null };
        viewportChanged();
        expect(meta()).toBe('· BINANCE · 1m');
        expect(ohlc()).toContain(fmtPrice(999, decimalsFor(999)));
        line.destroy();
    });
});
