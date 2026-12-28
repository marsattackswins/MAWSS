// @vitest-environment jsdom
// The `indicatorHighlight` renderer feature: a candle-width translucent band under the
// hovered candle in every indicator pane, off by default, styled by the host color.
import { describe, it, expect } from 'vitest';
import { NativeRenderer } from '../renderers/native/NativeRenderer';
import { CrosshairRenderer } from '../renderers/native/chrome/CrosshairRenderer';
import { sanitizeIndicatorHighlight } from '../renderers/native/core/chartConfig';
import { candleGeometry } from '../renderers/native/backend/candle-lod';
import { SceneGraph } from '../renderers/native/core/SceneGraph';
import { DARK_THEME } from '../core/theme';
import type { CoordinateSystem } from '../renderers/native/core/CoordinateSystem';

describe('sanitizeIndicatorHighlight', () => {
    it('keeps a color when enabled, and rejects disabled or malformed values', () => {
        expect(sanitizeIndicatorHighlight({ enabled: true, color: '#ff000080' })).toEqual({ color: '#ff000080' });
        expect(sanitizeIndicatorHighlight({ color: '#ff0000' })).toEqual({ color: '#ff0000' });
        expect(sanitizeIndicatorHighlight({ enabled: false, color: '#ff0000' })).toBeNull();
        expect(sanitizeIndicatorHighlight({ enabled: true, color: '' })).toBeNull();
        expect(sanitizeIndicatorHighlight(null)).toBeNull();
    });
});

describe('indicatorHighlight feature', () => {
    it('is a declared feature that reads back sanitized and clears when disabled', () => {
        const r = new NativeRenderer();
        expect(r.features).toContain('indicatorHighlight');
        expect(r.readFeature('indicatorHighlight')).toBeNull();
        r.applyFeature('indicatorHighlight', { enabled: true, color: '#ff000080' });
        expect(r.readFeature('indicatorHighlight')).toEqual({ color: '#ff000080' });
        r.applyFeature('indicatorHighlight', { enabled: false, color: '#ff000080' });
        expect(r.readFeature('indicatorHighlight')).toBeNull();
    });
});

describe('CrosshairRenderer indicator highlight', () => {
    function recorder() {
        const fills: Array<{ style: string; alpha: number; rect: [number, number, number, number] }> = [];
        const verticals: number[] = [];
        let at: [number, number] = [0, 0];
        const ctx = {
            font: '',
            textBaseline: '',
            textAlign: '',
            strokeStyle: '',
            fillStyle: '',
            lineWidth: 1,
            globalAlpha: 1,
            setTransform() {},
            clearRect() {},
            beginPath() {},
            moveTo(x: number, y: number) { at = [x, y]; },
            lineTo(x: number, y: number) { if (at[0] === x && at[1] !== y) verticals.push(x); },
            stroke() {},
            setLineDash() {},
            fillRect(x: number, y: number, w: number, h: number) { fills.push({ style: String(ctx.fillStyle), alpha: ctx.globalAlpha, rect: [x, y, w, h] }); },
            fillText() {},
            measureText: (t: string) => ({ width: t.length * 6 }),
        };
        return { ctx, fills, verticals };
    }

    function paint(highlight: unknown, bars = 30, crossX = 100) {
        const rec = recorder();
        const canvas = { width: 400, height: 300, getContext: () => rec.ctx } as unknown as HTMLCanvasElement;
        const cr = new CrosshairRenderer();
        cr.mount(canvas);
        const scene = new SceneGraph();
        scene.bars = Array.from({ length: bars }, (_, i) => ({ time: i, open: 1, high: 2, low: 0.5, close: 1.5 }));
        scene.crosshair = { x: crossX, y: 120 };
        scene.indicatorHighlight = sanitizeIndicatorHighlight(highlight);
        scene.panes.set('price', { id: 'price', kind: 'price', bounds: { top: 0, height: 100 }, scale: { min: 0, max: 100 }, axisFormat: 'price' } as never);
        scene.panes.set('rsi', { id: 'rsi', kind: 'study', bounds: { top: 100, height: 180 }, scale: { min: 0, max: 100 }, axisFormat: 'price' } as never);
        const coords = {
            dpr: 1,
            width: 380,
            height: 280,
            barInterval: 3_600_000,
            bodySpacing: () => 10,
            xToLogical: (x: number) => x / 10,
            logicalToX: (l: number) => l * 10,
            logicalToTime: (l: number) => 1_700_000_000_000 + l * 3_600_000,
            yToPrice: () => 50,
        } as unknown as CoordinateSystem;
        cr.render(scene, coords, DARK_THEME, null, null);
        return rec;
    }

    const bands = (fills: Array<{ style: string; alpha: number; rect: [number, number, number, number] }>) =>
        fills.filter((f) => f.style === '#ff000080');

    it('paints one candle-width band in the indicator pane only, in the chosen color', () => {
        // Bar 10 at x=100, pitch 10 px: same snapped body geometry as the candles.
        const g = candleGeometry(100, 10, 1, 1);
        const rec = paint({ enabled: true, color: '#ff000080' });
        expect(bands(rec.fills)).toEqual([{ style: '#ff000080', alpha: 1, rect: [g.bodyX, 100, g.bodyW, 180] }]);
    });

    it('paints nothing while the setting is off', () => {
        expect(bands(paint({ enabled: false, color: '#ff000080' }).fills)).toEqual([]);
        expect(bands(paint(null).fills)).toEqual([]);
    });

    it('lets the crosshair line follow the pointer between candles, while the band stays on the bar', () => {
        const g = candleGeometry(100, 10, 1, 1);
        const rec = paint({ enabled: true, color: '#ff000080' }, 30, 103.4);
        expect(rec.verticals).toEqual([103.5]);
        expect(bands(rec.fills)).toEqual([{ style: '#ff000080', alpha: 1, rect: [g.bodyX, 100, g.bodyW, 180] }]);
    });
});
