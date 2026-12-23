import { style } from '@vanilla-extract/css';
import { toRem } from 'folds';

/** On touch what surrounds a button belongs to it too. */
export const Act = style({
  position: 'relative',
  '@media': {
    '(pointer: coarse)': {
      '::before': { content: '', position: 'absolute', inset: `${toRem(-6)} ${toRem(-3)}` },
    },
  },
});

export const RoleDot = style({
  width: toRem(9),
  height: toRem(9),
  borderRadius: '50%',
  flexShrink: 0,
});
