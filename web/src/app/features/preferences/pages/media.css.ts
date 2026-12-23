import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** Shows and hides what belongs to a row. */
export const More = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(6),
  padding: `${toRem(6)} ${toRem(8)}`,
  marginRight: toRem(-8),
  borderRadius: config.radii.R300,
  cursor: 'pointer',
  selectors: {
    '&:hover': { backgroundColor: color.SurfaceVariant.Container },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
  '@media': { '(pointer: coarse)': { minHeight: toRem(40) } },
});
