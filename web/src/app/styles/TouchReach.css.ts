import { style } from '@vanilla-extract/css';
import { toRem } from 'folds';

/**
 * A small control takes a finger's tap a little beyond its edges, also where
 * it looks no larger. Less below than above: a list often starts there.
 */
export const TouchReach = style({
  '@media': {
    '(pointer: coarse)': {
      position: 'relative',
      selectors: {
        '&::after': {
          content: '',
          position: 'absolute',
          inset: `${toRem(-10)} ${toRem(-4)} ${toRem(-4)}`,
        },
      },
    },
  },
});
