import type { OHLCV } from '../../../core/model/ohlcv';
import type { VolumeLayerData } from '../../../core/model/volume-layers';
import type { CoordinateSystem, PaneBounds } from '../core/CoordinateSystem';
import { paintVolume } from './paintVolume';

/** Fraction of its own (study) pane the tallest visible volume column fills — leaves a sliver
 *  of headroom on top. Shared with the renderer's autoscale so the axis labels line up with the
 *  columns exactly (a value `v` sits at `(v / maxVol) * VOLUME_PANE_FILL_FRAC` of the pane). */
export const VOLUME_PANE_FILL_FRAC = 0.96;

/** Half-width (px) of one volume column — the candle body's half-width formula, so columns line up under their candles. */
function columnHalfWidth(barSpacing: number): number {
    return Math.max(0.5, Math.floor(barSpacing * 0.7) / 2);
}

interface VolumeRenderArgs {
    bars: readonly OHLCV[];
    /** Layer config pushed by the volume native indicator (null ⇒ layer off). */
    data: VolumeLayerData | null;
    /** The indicator is mounted and not hidden. */
    visible: boolean;
    coords: CoordinateSystem;
    /** The pixel extent of the pane the volume indicator lives in (columns clip to it). */
    bounds: PaneBounds;
    /** True when the indicator was moved into its own (study) pane — columns fill the pane
     *  instead of hugging `heightFrac` of it (the price-pane overlay proportion). */
    fillPane: boolean;
    /** Wipe the whole surface instead of last frame's column band (used when another
     *  painter, the VPVR profile, shares this canvas and may have painted above it). */
    fullClear?: boolean;
}

/**
 * The volume layer: its own canvas2d surface mounted BEHIND the data canvas, painting
 * bottom-anchored per-bar volume columns on the price pane. The columns carry their OWN
 * scale — the tallest VISIBLE bar spans `data.heightFrac` of the pane — computed here
 * each frame, so volume units never reach the price autoscale. Renderer-owned +
 * ephemeral (not part of the indicator model), like a plugin renderer layer.
 */
export class VolumeRenderer {
    private canvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;
    /** No volume to paint: the canvas is cleared and removed from the compositor. */
    private blank = true;
    /** CSS-px band the columns covered last frame — only it is cleared before the next
     *  paint (a full clearRect costs ~0.7 ms a frame in Firefox). */
    private dirty: [number, number, number, number] | null = null;
    private lastW = 0;
    private lastH = 0;

    mount(canvas: HTMLCanvasElement): void {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.blank = true;
        this.dirty = null;
        this.lastW = 0;
        this.lastH = 0;
    }

    destroy(): void {
        this.canvas = null;
        this.ctx = null;
        this.blank = true;
        this.dirty = null;
    }

    /** Paint the columns. Returns whether this call CLEARED the surface it shares with the
     *  VPVR profile — a full repaint wipes stale pixels for both, so the profile then paints
     *  without clearing. False means the canvas was left untouched (blank this frame). */
    render(args: VolumeRenderArgs): boolean {
        const ctx = this.ctx;
        const canvas = this.canvas;
        if (!ctx || !canvas) return false;
        const { bars, data, visible, coords, bounds, fillPane } = args;

        if (!data || !visible || bars.length === 0 || bounds.height <= 0) {
            this.clearBlank();
            return false;
        }

        // Visible bar-index window (bar index = logical index), padded nowhere — a half-off
        // column at either edge is included via the floor/ceil.
        const r = coords.visibleLogicalRange();
        const i0 = Math.max(0, Math.floor(r.from));
        const i1 = Math.min(bars.length - 1, Math.ceil(r.to));
        if (i0 > i1) {
            this.clearBlank();
            return false;
        }

        let maxVol = 0;
        for (let i = i0; i <= i1; i += 1) {
            const v = bars[i]?.volume;
            if (v != null && v > maxVol) maxVol = v;
        }
        if (maxVol <= 0) {
            this.clearBlank();
            return false;
        }

        this.show(); // put the layer back in the stack before replacing its pixels
        const dpr = coords.dpr;
        const cw = canvas.width / dpr;
        const ch = canvas.height / dpr;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (args.fullClear || canvas.width !== this.lastW || canvas.height !== this.lastH || this.dirty === null) {
            ctx.clearRect(0, 0, cw, ch);
            this.lastW = canvas.width;
            this.lastH = canvas.height;
        } else {
            const [dx, dy, dw, dh] = this.dirty;
            const x0 = Math.max(0, Math.floor(dx));
            const y0 = Math.max(0, Math.floor(dy));
            const x1 = Math.min(cw, Math.ceil(dx + dw));
            const y1 = Math.min(ch, Math.ceil(dy + dh));
            if (x1 > x0 && y1 > y0) ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
        }
        const halfW = columnHalfWidth(coords.bodySpacing());
        const maxH = bounds.height * (fillPane ? VOLUME_PANE_FILL_FRAC : data.heightFrac);
        const x0 = coords.logicalToX(i0) - halfW - 1;
        const x1 = coords.logicalToX(i1) + halfW + 1;
        const y0 = bounds.top + bounds.height - maxH - 1;
        const y1 = bounds.top + bounds.height + 1;
        this.dirty = [x0, y0, x1 - x0, y1 - y0];
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, bounds.top, coords.width, bounds.height); // clip to the host pane's data area
        ctx.clip();
        paintVolume(ctx, bars, {
            i0,
            i1,
            xOf: (i) => coords.logicalToX(i),
            halfW,
            bottomY: bounds.top + bounds.height,
            // In its own pane the tallest visible bar nearly fills the pane; as a price-pane
            // overlay it occupies the configured bottom fraction.
            maxH,
            maxVol,
        }, { up: data.upColor, down: data.downColor });
        ctx.restore();
        return true;
    }

    /** Clear the stale frame once, then take the canvas out of the compositor: an empty
     *  full-size layer still costs a composite every frame (most of all in Firefox). */
    private clearBlank(): void {
        const ctx = this.ctx;
        const canvas = this.canvas;
        if (!ctx || !canvas || this.blank) return;
        // Hiding happens once, not per frame: wipe the whole surface so no stale
        // column survives a resize between shows.
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        this.dirty = null;
        this.blank = true;
    }

    private show(): void {
        this.blank = false;
    }
}
