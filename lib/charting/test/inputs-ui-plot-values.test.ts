// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { InputsUI } from '../renderers/shared/InputsUI';

describe('InputsUI.setPlotValues', () => {
    it('updates changing values without replacing their existing spans', () => {
        const ui = Object.create(InputsUI.prototype) as InputsUI;
        const valuesEl = document.createElement('span');
        const row = {
            id: 'indicator',
            showValues: null,
            highlighted: false,
            valuesEl,
            plotValues: [],
            plotValuesKey: '',
        };
        Object.assign(ui, { rows: new Map([['indicator', row]]), valuesVisible: true });

        ui.setPlotValues(new Map([['indicator', [
            { value: '12.30', color: 'rgb(255, 0, 0)' },
            { value: '45.60', color: 'rgb(0, 128, 0)' },
        ]]]));
        const first = valuesEl.children[0];
        const second = valuesEl.children[1];

        ui.setPlotValues(new Map([['indicator', [
            { value: '12.31', color: 'rgb(0, 0, 255)' },
            { value: '45.61', color: 'rgb(0, 128, 0)' },
        ]]]));

        expect(valuesEl.children[0]).toBe(first);
        expect(valuesEl.children[1]).toBe(second);
        expect(first?.textContent).toBe('12.31');
        expect((first as HTMLSpanElement).style.color).toBe('rgb(0, 0, 255)');

        ui.setPlotValues(new Map([['indicator', [{ value: '12.32', color: 'rgb(0, 0, 255)' }]]]));
        expect(valuesEl.children).toHaveLength(1);
        expect(valuesEl.children[0]).toBe(first);
        expect(first?.textContent).toBe('12.32');
    });
});
