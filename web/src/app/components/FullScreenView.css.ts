import { style } from '@vanilla-extract/css';

// Use the same body-level stacking plane as vaul/Radix drawers. Newly opened
// surfaces are last in the DOM and receive pointer and focus ownership.
export const Frame = style({
  position: 'fixed',
  inset: 0,
  zIndex: 9999,
  outline: 'none',
  border: 0,
});
export const HiddenTitle = style({
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
});
