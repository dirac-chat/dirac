import { style } from '@vanilla-extract/css';
import { darkTheme, lightTheme } from 'folds';

// The mark's body is near-black on a light ground and off-white on a dark
// one; its ring keeps the accent in both.
export const DiracMark = style({
  display: 'block',
  flexShrink: 0,
  color: '#16171A',
  selectors: {
    [`:root.${lightTheme} &`]: { color: '#16171A' },
    [`:root.${darkTheme} &`]: { color: '#F4F4F5' },
  },
});
