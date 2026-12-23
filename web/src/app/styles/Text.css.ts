import { style } from '@vanilla-extract/css';

/** Breaks a word that is longer than its column, however narrow a flex row makes it. */
export const BreakWord = style({ overflowWrap: 'anywhere' });

export const LineClamp3 = style({
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 3,
  overflow: 'hidden',
});

/** Words for a screen reader alone. */
export const Spoken = style({
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});
