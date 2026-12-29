import { globalStyle, style } from '@vanilla-extract/css';
import { toRem } from 'folds';

/** The most room there is for a menu, which keeps off the edges of the window. */
export const MENU_ROOM = {
  height: `calc(100vh - var(--keyboard-cover, 0px) - ${toRem(16)})`,
  width: `calc(100vw - ${toRem(16)})`,
};

/** Covers the window; in it lies a box with the menu. */
export const Layer = style({});
// Without weight: what a menu says of its own size goes first.
globalStyle(`:where(${Layer} > div > *)`, {
  maxHeight: MENU_ROOM.height,
  maxWidth: MENU_ROOM.width,
});
// One that has not enough room scrolls.
globalStyle(`${Layer} > div > *`, { overflowY: 'auto', overscrollBehavior: 'contain' });
