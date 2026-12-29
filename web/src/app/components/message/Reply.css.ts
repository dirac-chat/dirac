import { style } from '@vanilla-extract/css';
import { DefaultReset, config, toRem } from 'folds';

/** The line as a whole: as high as a line of text, also while there is none. */
export const Line = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S100,
    minWidth: 0,
    maxWidth: '100%',
    // A homeserver may be longer than the line itself.
    overflowX: 'clip',
    minHeight: config.lineHeight.T300,
    marginBottom: toRem(1),
    textAlign: 'start',
    selectors: { 'button&': { cursor: 'pointer' } },
  },
]);

export const Who = style({
  display: 'flex',
  alignItems: 'center',
  flexShrink: 0,
  maxWidth: toRem(200),
});

/** On a phone more than half of the window: name and ID need it, the words are cut anyway. */
const WITH_ID = `min(${toRem(300)}, 54vw)`;

/**
 * With the user ID beside the name. Neither lies over the words of the
 * message, which give way where a long homeserver and some of the name need
 * more.
 */
export const WhoWithId = style({
  gap: config.space.S100,
  maxWidth: WITH_ID,
  minWidth: 'min-content',
  overflow: 'hidden',
});

export const Name = style({
  minWidth: 0,
  selectors: {
    [`${WhoWithId} > &`]: {
      display: 'grid',
      // Never without its first letters.
      gridTemplateColumns: 'minmax(4ch, max-content)',
      minWidth: 'min-content',
      maxWidth: `calc(0.6 * ${WITH_ID})`,
    },
  },
});

/**
 * It gives way before the name, down to its homeserver and some letters: these
 * tell one person from another who took their name.
 */
export const Id = style({
  selectors: {
    [`${WhoWithId} > &`]: {
      display: 'grid',
      gridTemplateColumns: 'minmax(3ch, max-content) max-content',
      flexShrink: 1000,
      minWidth: 'min-content',
    },
  },
});

export const Arrow = style({ flexShrink: 0, marginRight: toRem(2) });

export const Words = style({
  minWidth: 0,
  overflow: 'hidden',
  opacity: config.opacity.P300,
  selectors: { [`${Line}:hover &`]: { opacity: config.opacity.P500 } },
});

export const Thread = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: config.space.S100,
    opacity: config.opacity.P300,
    selectors: {
      'button&': { cursor: 'pointer' },
      '&:hover': { opacity: config.opacity.P500 },
    },
  },
]);
