import { globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { color, config } from 'folds';

// Use the same body-level stacking plane as vaul/Radix drawers. Newly opened
// surfaces are last in the DOM and receive pointer and focus ownership.
export const Frame = style({
  position: 'fixed',
  inset: 0,
  zIndex: 9999,
  outline: 'none',
  border: 0,
});
/** What a keyboard leaves of the window (`utils/pageStaysPut.ts`). */
const SHOWN = 'calc(100% - var(--keyboard-cover, 0px))';
/**
 * The frame in a window that got wide since it opened, or on a phone on its
 * side: a box in the middle of what is seen.
 */
export const Boxed = style({
  margin: 'auto',
  bottom: 'var(--keyboard-cover, 0px)',
  selectors: {
    '&&': { height: SHOWN, boxShadow: `0 0 0 100vmax ${color.Other.Overlay}` },
  },
});
const fits = (height: string) => ({
  selectors: { '&&': { height: 'fit-content', maxHeight: `min(${height}, ${SHOWN})` } },
});
/** Such a box that is only as high as what is in it, up to the height of its size. */
export const Fits = styleVariants({
  300: fits(config.size.ModalHeight300),
  400: fits(config.size.ModalHeight400),
  500: fits(config.size.ModalHeight500),
});
// More than that scrolls inside, where the page has a part that does.
Object.values(Fits).forEach((box) => globalStyle(`${box} > *`, { minHeight: 0 }));
export const HiddenTitle = style({
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
});
