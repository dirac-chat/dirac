import { style } from '@vanilla-extract/css';
import { config } from 'folds';
import { NARROW_PAGE } from '../../utils/textScale';

// MOBILE_BREAKPOINT of useScreenSize, where Settings become the phone layout.
const phone = '(max-width: 750px)';
const inNarrow = `.${NARROW_PAGE} &`;

// On a phone the words claim most of the width, and a control that does not
// fit beside them goes below instead of squeezing them into a narrow column.
// A switch still fits beside its words.
export const tile = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  '@media': { [phone]: { flexWrap: 'wrap' } },
  selectors: { [inNarrow]: { flexWrap: 'wrap' } },
});

/** The control always has a line of its own, and what comes first stands at the top. */
export const stacked = style({ flexWrap: 'wrap', alignItems: 'flex-start' });

export const before = style({ display: 'flex', flexShrink: 0 });

export const words = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  flexGrow: 1,
  minWidth: 0,
  '@media': { [phone]: { flexBasis: '60%' } },
  // Beside what comes first, however long they are.
  selectors: {
    [inNarrow]: { flexBasis: '60%' },
    [`${stacked} > &`]: { flexBasis: 0 },
  },
});

export const control = style({
  display: 'flex',
  flexShrink: 0,
  minWidth: 0,
  '@media': { [phone]: { maxWidth: '100%' } },
  selectors: {
    [inNarrow]: { maxWidth: '100%' },
    [`${stacked} > &`]: { flexBasis: '100%' },
  },
});
