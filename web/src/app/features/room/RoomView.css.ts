import { style } from '@vanilla-extract/css';
import { DefaultReset, config } from 'folds';

/** The messages take the height that is left. */
export const Messages = style([
  DefaultReset,
  { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
]);

export const Composer = style([
  DefaultReset,
  { display: 'flex', flexDirection: 'column', flexShrink: 0 },
]);

export const Box = style([DefaultReset, { padding: `0 ${config.space.S400}` }]);

/**
 * The line of readers. The bar that an attached keyboard brings on an iPad lies
 * over it, not over the message box.
 */
export const Readers = style([
  DefaultReset,
  { minHeight: 'calc(var(--bar-cover, 0px) - var(--safe-area-bottom, 0px))' },
]);

/** It keeps its faces, and takes no room. */
export const ReadersAway = style({ height: 0, overflow: 'hidden', visibility: 'hidden' });
