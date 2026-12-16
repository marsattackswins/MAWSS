// Field CONTROLLER — layout math and descriptor types. No DOM.

export type FieldGridVariant = 'settings' | 'inputs';
export type FieldLabelSize = 'sm' | 'md';

/** Label↔control and between-row rhythm shared by the settings surfaces. */
export const FIELD_GAP_PX = 16;

/** Grid tracks for a field grid. Settings spread the label column and hug the
 *  control column at the right edge (a full-width, scannable list); inputs give the
 *  leftover space to the control column. Mobile flips the label to a flexible track. */
export function fieldGridColumns(variant: FieldGridVariant, mobile: boolean): string {
    if (variant === 'inputs') return mobile ? 'minmax(0,1fr) auto' : 'max-content 1fr';
    return 'minmax(0,1fr) max-content';
}
