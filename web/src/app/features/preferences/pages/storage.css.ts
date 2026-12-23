import { style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';

/** What takes the space, side by side in one bar. */
export const Bar = style({
  display: 'flex',
  gap: 2,
  height: toRem(14),
  borderRadius: toRem(5),
  overflow: 'hidden',
  backgroundColor: color.SurfaceVariant.Container,
});
export const Legend = style({
  display: 'grid',
  gridTemplateColumns: `repeat(auto-fill, minmax(${toRem(190)}, 1fr))`,
  gap: `${toRem(6)} ${toRem(20)}`,
  paddingTop: toRem(12),
});
export const Part = style({ display: 'flex', alignItems: 'center', gap: toRem(8) });
export const PartName = style({ flexGrow: 1 });
export const Swatch = style({
  width: toRem(10),
  height: toRem(10),
  borderRadius: toRem(3),
  flexShrink: 0,
});

export const Lead = style({ padding: `${toRem(10)} 0` });
