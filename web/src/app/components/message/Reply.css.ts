import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

// The reply arrow's tail reaches the right edge of its box, beside the name's
// capitals: a little room keeps the two apart.
export const ReplyArrow = style({
  marginRight: toRem(2),
});

export const ThreadIndicator = style({
  opacity: config.opacity.P300,

  selectors: {
    'button&': {
      cursor: 'pointer',
    },
    ':hover&': {
      opacity: config.opacity.P500,
    },
  },
});

export const Reply = style({
  marginBottom: toRem(1),
  minWidth: 0,
  maxWidth: '100%',
  minHeight: config.lineHeight.T300,
  selectors: {
    'button&': {
      cursor: 'pointer',
    },
  },
});

/** Room for a name and the user ID beside it, and still for what was said. */
export const ReplyNameWithId = style({
  minWidth: 0,
  // Not a part of the line: that is only as wide as what is in it.
  maxWidth: `min(${toRem(300)}, 48vw)`,
  columnGap: config.space.S100,
});

/** The ID gives way before the name does. */
export const ReplyName = style({ display: 'flex', flexShrink: 0, maxWidth: '60%' });

export const ReplyContent = style({
  opacity: config.opacity.P300,

  selectors: {
    [`${Reply}:hover &`]: {
      opacity: config.opacity.P500,
    },
  },
});
