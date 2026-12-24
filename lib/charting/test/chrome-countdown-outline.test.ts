import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../renderers/native/chrome/contrast', () => ({
    tagTextColor: (bg: string) => {
        const m = /^#([0-9a-f]{6})$/i.exec(bg);
        if (!m) return '#ffffff';
        const n = parseInt(m[1]!, 16);
        const l = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
        return l >= 0.4 ? '#000000' : '#ffffff';
    },
}));

import { ChromeRenderer } from '../renderers/native/chrome/ChromeRenderer';
import { SceneGraph } from '../renderers/native/core/SceneGraph';
import { CoordinateSystem } from '../renderers/native/core/CoordinateSystem';
import { DARK_THEME } from '../core/theme';

interface DrawOp {
    kind: 'fillRect' | 'strokeRect' | 'fillText';
    style: string;
    font: string;
    args: unknown[];
}

function fakeCanvas(width: number, height: number) {
    const ops: DrawOp[] = [];
    const ctx = {
        setTransform() {},
        clearRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        setLineDash() {},
        measureText(t: string) {
            return { width: t.length * 7 };
        },
        fillRect(x: number, y: number, w: number, h: number) {
            ops.push({ kind: 'fillRect', style: this.fillStyle, font: this.font, args: [x, y, w, h] });
        },
        strokeRect(x: number, y: number, w: number, h: number) {
            ops.push({ kind: 'strokeRect', style: this.strokeStyle, font: this.font, args: [x, y, w, h] });
        },
        fillText(t: string, x: number, y: number) {
            ops.push({ kind: 'fillText', style: this.fillStyle, font: this.font, args: [t, x, y] });
        },
        font: '',
        textBaseline: '',
        textAlign: 'start',
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
    };
    return { canvas: { width, height, getContext: () => ctx } as unknown as HTMLCanvasElement, ops };
}

const T0 = Date.UTC(2026, 8, 9, 14, 44, 0);

function setupScene(opts: { showPriceLabel: boolean; showCountdown: boolean }) {
    const s = new SceneGraph();
    const pane = s.ensurePane('price', 'price', 0, 1);
    pane.bounds = { top: 0, height: 300 };
    pane.scale.min = 90;
    pane.scale.max = 110;
    s.bars = [
        { time: T0 - 60_000, open: 100, high: 103, low: 99, close: 102, volume: 10 },
        { time: T0, open: 102, high: 105, low: 98, close: 100, volume: 10 }, // close < open → downColor
    ];
    s.showPriceLine = false;
    s.showPriceLabel = opts.showPriceLabel;
    s.showCountdown = opts.showCountdown;
    s.showAxisLabels = false;

    const coords = new CoordinateSystem();
    coords.setSize(700, 300, 1);
    coords.appendBar(T0 - 60_000);
    coords.appendBar(T0);
    return { s, coords };
}

describe('ChromeRenderer countdown chip outline', () => {
    afterEach(() => vi.useRealTimers());

    it('draws the merged countdown row as an outlined box under the solid price label', () => {
        vi.useFakeTimers();
        vi.setSystemTime(T0 + 38_000); // 00:22 remaining

        const { canvas, ops } = fakeCanvas(800, 320);
        const { s, coords } = setupScene({ showPriceLabel: true, showCountdown: true });
        const chrome = new ChromeRenderer();
        chrome.mount(canvas);
        chrome.render(s, coords, DARK_THEME);

        const priceFill = ops.find((o) => o.kind === 'fillRect' && o.style === DARK_THEME.downColor);
        const cdFill = ops.find((o) => o.kind === 'fillRect' && o.style === DARK_THEME.background);
        const cdStroke = ops.find((o) => o.kind === 'strokeRect' && o.style === DARK_THEME.downColor);
        const cdText = ops.find((o) => o.kind === 'fillText' && o.args[0] === '00:22');

        expect(priceFill).toBeDefined();
        expect(cdFill).toBeDefined();
        expect(cdStroke).toBeDefined();
        expect(cdText).toBeDefined();

        // Price label is 16px tall on top; countdown is 16px tall directly underneath.
        const [, py, pw, ph] = priceFill!.args as number[];
        const [, cy, cw, ch] = cdFill!.args as number[];
        expect(ph).toBe(16);
        expect(ch).toBe(16);
        expect(cy).toBe(py + 16);
        expect(cw).toBe(pw);

        // Outline sits on the countdown box's 1px inner border.
        expect(cdStroke!.args).toEqual([701.5, cy + 0.5, cw - 1, 15]);
        // Text on the dark background uses high-contrast white and a slightly smaller font.
        expect(cdText!.style).toBe('#ffffff');
        expect(cdText!.font).toBe(`${s.style.fontSize - 2}px ${DARK_THEME.fontFamily}`);
    });

    it('draws a lone countdown chip as an outlined box centered on the price level', () => {
        vi.useFakeTimers();
        vi.setSystemTime(T0 + 38_000); // 00:22 remaining

        const { canvas, ops } = fakeCanvas(800, 320);
        const { s, coords } = setupScene({ showPriceLabel: false, showCountdown: true });
        const chrome = new ChromeRenderer();
        chrome.mount(canvas);
        chrome.render(s, coords, DARK_THEME);

        expect(ops.find((o) => o.kind === 'fillRect' && o.style === DARK_THEME.downColor)).toBeUndefined();
        const cdFill = ops.find((o) => o.kind === 'fillRect' && o.style === DARK_THEME.background);
        const cdStroke = ops.find((o) => o.kind === 'strokeRect' && o.style === DARK_THEME.downColor);
        expect(cdFill).toBeDefined();
        expect(cdStroke).toBeDefined();
        const [, cy, cw, ch] = cdFill!.args as number[];
        expect(ch).toBe(16);
        expect(cdStroke!.args).toEqual([701.5, cy + 0.5, cw - 1, 15]);
    });
});
