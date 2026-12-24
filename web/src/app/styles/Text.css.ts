import { style } from '@vanilla-extract/css';

/** Breaks a word that is longer than its column, however narrow a flex row makes it. */
export const BreakWord = style({ overflowWrap: 'anywhere' });

/**
 * For a name or topic with `dir="auto"` in a row that starts at the left: its
 * text runs its own way, cut off at its own end, and stands where any other does.
 */
export const OwnDirection = style({
  textAlign: 'left',
});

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
