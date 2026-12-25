import { style } from '@vanilla-extract/css';
import { config } from 'folds';

/** No box of its own: the layout below fills the window by itself. */
export const Client = style({ display: 'contents' });

/** Over all of the client, with what it has open. */
export const Cover = style({
  position: 'fixed',
  inset: 0,
  zIndex: config.zIndex.Max,
  display: 'flex',
  flexDirection: 'column',
});

export const Options = style({
  position: 'fixed',
  top: `calc(var(--window-inset-top) + ${config.space.S100})`,
  right: `calc(var(--safe-area-right) + ${config.space.S100})`,
});
