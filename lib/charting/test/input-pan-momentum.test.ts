import { describe, it, expect, vi } from 'vitest';
import { InputController, type InputControllerDeps } from '../renderers/native/core/InputController';
import { CoordinateSystem } from '../renderers/native/core/CoordinateSystem';

function fakeElement() {
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    return {
        addEventListener(type: string, fn: (e: unknown) => void) {
            (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn);
        },
        removeEventListener(type: string, fn: (e: unknown) => void) {
            listeners.get(type)?.delete(fn);
        },
        getBoundingClientRect: () => ({ left: 0, top: 0 }),
        style: { setProperty() {} } as unknown as CSSStyleDeclaration,
        setPointerCapture() {},
        releasePointerCapture() {},
        fire(type: string, e: Record<string, unknown>) {
            for (const fn of [...(listeners.get(type) ?? [])]) fn(e);
        },
    };
}

function harness() {
    const cs = new CoordinateSystem();
    cs.setSize(800, 200, 1);
    cs.setBars([1000, 2000, 3000, 4000, 5000]);
    cs.setViewport({ barSpacing: 50, rightOffset: 2 });
    const fling = vi.fn();
    const deps = {
        getCoords: () => cs,
        apply: vi.fn(),
        zoomTo: vi.fn(),
        fling,
        onPointerMove: vi.fn(),
        onClick: vi.fn(),
        beginPriceScale: vi.fn(),
        priceScaleBy: vi.fn(),
        beginPricePan: () => false,
        pricePanBy: vi.fn(),
        resetPriceScale: vi.fn(),
        dataDblClick: vi.fn(),
        paneSeparatorAt: () => false,
        beginPaneResize: vi.fn(),
        paneResizeBy: vi.fn(),
        resetPaneSize: vi.fn(),
        resetView: vi.fn(),
    } satisfies InputControllerDeps;
    const ctl = new InputController(deps);
    const el = fakeElement();
    ctl.attach(el as unknown as HTMLElement);
    return { el, fling };
}

describe('InputController pan momentum (fling)', () => {
    it('emits fling with rightOffset velocity on a fast drag release', () => {
        const { el, fling } = harness();
        el.fire('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 200, clientY: 100, timeStamp: 100 });
        el.fire('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 220, clientY: 100, timeStamp: 110 });
        el.fire('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 240, clientY: 100, timeStamp: 120 });
        el.fire('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 240, clientY: 100, timeStamp: 125 });

        expect(fling).toHaveBeenCalledTimes(1);
        expect(fling.mock.calls[0][0]).toBeLessThan(0);
    });

    it('does not fling when the pointer paused before release', () => {
        const { el, fling } = harness();
        el.fire('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 200, clientY: 100, timeStamp: 100 });
        el.fire('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 240, clientY: 100, timeStamp: 110 });
        el.fire('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 240, clientY: 100, timeStamp: 250 });

        expect(fling).not.toHaveBeenCalled();
    });
});
