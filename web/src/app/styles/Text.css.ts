import { style } from '@vanilla-extract/css';

/** Breaks a word that is longer than its column, however narrow a flex row makes it. */
export const BreakWord = style({ overflowWrap: 'anywhere' });

/** The first lines of a text, with an ellipsis where the rest is cut off. */
const firstLines = (count: number) =>
  style({
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: count,
    overflow: 'hidden',
  });

export const LineClamp2 = firstLines(2);
export const LineClamp3 = firstLines(3);

/** Words for a screen reader alone. */
export const Spoken = style({
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});
