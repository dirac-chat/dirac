import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';

/** All of a tile, whatever is laid over it. Named by others: it has a click of its own. */
export const RelativeBase = style({
  position: 'relative',
  width: '100%',
  height: '100%',
});

/** One of the layers of a tile. */
export const Layer = style([
  DefaultReset,
  {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
]);

export const Blurred = style({
  filter: 'blur(44px)',
  pointerEvents: 'none',
});

/** The cover takes a press anywhere on it. */
export const Cover = style({
  cursor: 'pointer',
});

/** What is said in the lower corners, such as the size of a file. */
export const Foot = style([
  DefaultReset,
  {
    position: 'absolute',
    left: config.space.S200,
    right: config.space.S200,
    bottom: config.space.S200,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: config.space.S200,
    pointerEvents: 'none',
  },
]);

export const FootEnd = style({
  marginLeft: 'auto',
});

/** The button that covers a picture or film again, for a pointer on it or the keyboard. */
export const HideButton = style({
  position: 'absolute',
  top: config.space.S200,
  left: config.space.S200,
  zIndex: 1,
  opacity: 0,
  selectors: {
    [`${RelativeBase}:hover &, ${RelativeBase}:focus-within &`]: {
      opacity: 1,
    },
  },
  '@media': {
    // A finger finds it in the message's menu; here it would be hit unseen.
    '(hover: none) and (pointer: coarse)': {
      display: 'none',
    },
  },
});

/** What was sent as a picture and is none: its name, and its file to save. */
export const NoPicture = style({
  containerType: 'size',
});

export const NoPictureParts = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S200,
  minWidth: 0,
  maxWidth: '100%',
  padding: `0 ${config.space.S200}`,
  '@container': {
    // A flat tile has room for one line.
    '(max-height: 5rem)': {
      flexDirection: 'row',
    },
  },
});

export const FileError = style({
  color: color.Critical.Main,
});
