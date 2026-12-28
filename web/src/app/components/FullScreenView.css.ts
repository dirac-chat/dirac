import { style } from '@vanilla-extract/css';
import { color } from 'folds';

// Use the same body-level stacking plane as vaul/Radix drawers. Newly opened
// surfaces are last in the DOM and receive pointer and focus ownership.
export const Frame = style({
  position: 'fixed',
  inset: 0,
  zIndex: 9999,
  outline: 'none',
  border: 0,
});
/** The frame in a window that got wide since it opened: a box in its middle. */
export const Boxed = style({
  margin: 'auto',
  selectors: { '&&': { boxShadow: `0 0 0 100vmax ${color.Other.Overlay}` } },
});
export const HiddenTitle = style({
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
});
