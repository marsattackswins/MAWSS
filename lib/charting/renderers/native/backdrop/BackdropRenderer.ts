import type { VelaTheme } from '../../../core/options';
import type { CoordinateSystem } from '../core/CoordinateSystem';
import { percentScaleFor, type SceneGraph } from '../core/SceneGraph';
import { paneAxisTicks, timeTicks } from '../chrome/ticks';
import { tzOffsetMs } from '../chrome/tz';

/** Clip one time-band rectangle to its permitted horizontal paint interval. */
export function clipHighlightRect(x1: number, x2: number, left: number, right: number): { x: number; width: number } | null {
    const x = Math.max(left, x1);
    const end = Math.min(right, x2);
    return end > x ? { x, width: end - x } : null;
}

/**
 * The logical SLOT boundary a session-band edge lands on. Bars belong to a band by
 * their open time (`[from, to)` semantics), so an edge must sit BETWEEN the last bar
 * inside and the first bar outside — never through a candle body. `logical` is the
 * edge timestamp's fractional bar index: an exact bar open (integer) yields that bar's
 * own slot start; a timestamp between opens (a gap, or mid-bar) yields the boundary
 * before the next bar — which is the same pixel from either side, so adjacent bands
 * meet seamlessly across barless stretches like a maintenance halt.
 */
export function bandEdgeSlot(logical: number): number {
    return Math.ceil(logical) - 0.5;
}

/**
 * The backdrop layer (L-2): session highlights + the axis gridlines, on their own
 * canvas at the very BOTTOM of the canvas pile. The grid used to be painted inside the
 * data canvas, but SDK layer canvases can slot BELOW that canvas (an indicator
 * restacked behind the candles takes its layer canvas along) — and nothing may ever
 * paint under the grid. Keeping the grid on the bottom-most canvas makes that
 * invariant structural instead of hoping every layer stays above it. Repainted on
 * data frames only, from the same scene/coords the geometry backend reads.
 */
export class BackdropRenderer {
    private canvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;
    /** CSS-px rects painted last frame — cleared before the next paint instead of the
     *  whole canvas (a full clearRect costs ~0.7 ms a frame in Firefox; the grid is a
     *  handful of thin lines plus any highlight bands). */
    private dirty: Array<[number, number, number, number]> = [];
    private pending: Array<[number, number, number, number]> = [];
    private lastW = 0;
    private lastH = 0;

    mount(canvas: HTMLCanvasElement): void {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.dirty = [];
        this.pending = [];
        this.lastW = 0;
        this.lastH = 0;
    }

    destroy(): void {
        this.canvas = null;
        this.ctx = null;
        this.dirty = [];
        this.pending = [];
    }

    /** Paint one frame: highlight bands first, gridlines on top (the order they had inside
     *  the data canvas). `gridAlpha` fades the gridlines as a reveal-under layer opens. */
    render(scene: SceneGraph, coords: CoordinateSystem, theme: VelaTheme, gridAlpha: number): void {
        const ctx = this.ctx;
        const canvas = this.canvas;
        if (!ctx || !canvas) return;

        const dpr = coords.dpr;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        // A resized canvas is already blank — only clear the old rects on the same surface.
        if (canvas.width !== this.lastW || canvas.height !== this.lastH) {
            this.dirty = [];
            this.lastW = canvas.width;
            this.lastH = canvas.height;
        }
        if (this.dirty.length > 0) {
            const w = canvas.width / dpr;
            const h = canvas.height / dpr;
            for (const [x, y, rw, rh] of this.dirty) {
                const x0 = Math.max(0, Math.floor(x - 1));
                const y0 = Math.max(0, Math.floor(y - 1));
                const x1 = Math.min(w, Math.ceil(x + rw + 1));
                const y1 = Math.min(h, Math.ceil(y + rh + 1));
                if (x1 > x0 && y1 > y0) ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
            }
            this.dirty = [];
        }

        this.pending = [];
        try {
            // Same gate as the geometry backend: no grid before data reaches the view.
            const n = coords.barCount;
            if (n === 0) return;
            const vr = coords.visibleLogicalRange();
            if (Math.min(n - 1, Math.ceil(vr.to)) < Math.max(0, Math.floor(vr.from))) return;

            this.drawHighlights(ctx, scene, coords);
            this.drawGrid(ctx, scene, coords, theme, coords.width, gridAlpha);
        } finally {
            this.dirty = this.pending;
            this.pending = [];
        }
    }

    /** Renderer-owned session highlight bands: full-height (all panes), behind the grid.
     *  Session-zone washes paint first (edges snapped to bar-slot boundaries so a band
     *  never cuts a candle in two), host highlights on top (continuous time mapping —
     *  hosts may paint sub-bar spans). */
    private drawHighlights(ctx: CanvasRenderingContext2D, scene: SceneGraph, coords: CoordinateSystem): void {
        const sessions = scene.sessionHighlightBands();
        if (sessions.length > 0) {
            // Calendar windows may extend beyond loaded candles (the tracker fetches ahead
            // for live charts). Paint only the occupied bar slots: no wash before history,
            // and none in right-side whitespace beyond the current bar.
            const left = Math.max(0, coords.logicalToX(-0.5));
            const right = Math.min(coords.width, coords.logicalToX(coords.barCount - 0.5));
            this.drawHighlightSet(ctx, sessions, coords, left, right, true);
        }
        this.drawHighlightSet(ctx, scene.highlights, coords, 0, coords.width, false);
    }

    private drawHighlightSet(ctx: CanvasRenderingContext2D, bands: ReturnType<SceneGraph['sessionHighlightBands']>, coords: CoordinateSystem, left: number, right: number, snapToSlots: boolean): void {
        const edgeX = (ms: number): number => (snapToSlots ? coords.logicalToX(bandEdgeSlot(coords.timeToLogical(ms))) : coords.timeToX(ms));
        for (const band of bands) {
            const rect = clipHighlightRect(edgeX(band.from), edgeX(band.to), left, right);
            if (!rect) continue;
            ctx.fillStyle = band.color;
            ctx.fillRect(rect.x, 0, rect.width, coords.height);
            this.pending.push([rect.x, 0, rect.width, coords.height]);
        }
    }

    // ── grid ── vert/horz gate on `scene.showGrid` AND their own per-axis visibility
    // (style); each uses its own color. Pane separators are drawn on the chrome layer
    // (full-width, above the data) so series never overpaint them.
    private drawGrid(ctx: CanvasRenderingContext2D, scene: SceneGraph, coords: CoordinateSystem, theme: VelaTheme, dataW: number, gridAlpha: number): void {
        const panes = scene.orderedPanes();
        const { gridVert, gridHorz } = scene.style;
        const vertColor = gridVert.color ?? theme.gridColor;
        const horzColor = gridHorz.color ?? theme.gridColor;
        ctx.lineWidth = 1;
        if (scene.showGrid && gridVert.visible) {
            ctx.globalAlpha = gridAlpha; // fade the grid out as a reveal-under style opens up
            ctx.strokeStyle = vertColor;
            const tr = coords.visibleTimeRange();
            const offset = tzOffsetMs((tr.from + tr.to) / 2, scene.timezone);
            ctx.beginPath();
            for (const tick of timeTicks(tr.from, tr.to, 8, offset, scene.timeLabelFormat)) {
                const x = Math.round(coords.timeToX(tick.time)) + 0.5;
                if (x < 0 || x > dataW) continue;
                ctx.moveTo(x, 0);
                ctx.lineTo(x, coords.height);
                this.pending.push([x - 1, 0, 3, coords.height]);
            }
            ctx.stroke();
        }
        for (const pane of panes) {
            if (scene.showGrid && gridHorz.visible && !pane.collapsed) {
                ctx.globalAlpha = gridAlpha; // fade horizontal gridlines so they don't show through fading candles
                ctx.strokeStyle = horzColor;
                const pct = percentScaleFor(scene, pane);
                ctx.beginPath();
                for (const t of paneAxisTicks(pane.scale, pane.bounds.height, pct, undefined, pane.axisFormat)) {
                    const y = Math.round(coords.priceToY(t.price, pane.scale, pane.bounds)) + 0.5;
                    if (y < pane.bounds.top || y > pane.bounds.top + pane.bounds.height) continue;
                    ctx.moveTo(0, y);
                    ctx.lineTo(dataW, y);
                    this.pending.push([0, y - 1, dataW, 3]);
                }
                ctx.stroke();
            }
        }
        ctx.globalAlpha = 1;
    }
}
