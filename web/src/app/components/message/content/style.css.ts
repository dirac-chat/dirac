import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';

/** All of a tile, whatever is laid over it. Named by others: it has a click of its own. */
export const RelativeBase = style([
  DefaultReset,
  {
    position: 'relative',
    width: '100%',
    height: '100%',
  },
]);

/** One of the layers of a tile, with what it holds in the middle. */
export const Layer = style([
  DefaultReset,
  {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: config.space.S200,
  },
]);

/** The same with the place itself drawn, where nothing else shows it. */
export const FramedLayer = style([
  Layer,
  { backgroundColor: color.SurfaceVariant.Container, borderRadius: config.radii.R400 },
]);

export const Blurred = style({
  filter: 'blur(44px)',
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
    inset: `auto ${config.space.S100} ${config.space.S100}`,
    display: 'flex',
    gap: config.space.S200,
    pointerEvents: 'none',
  },
]);

export const FootEnd = style({
  marginLeft: 'auto',
});

const topCorner = style([
  DefaultReset,
  {
    position: 'absolute',
    top: config.space.S100,
    left: config.space.S100,
    display: 'flex',
  },
]);

/** The button that covers a picture again. */
export const HideButton = style([topCorner, { zIndex: 1 }]);

/** What developers are told of the file shown; it makes way for the button. */
export const FileShown = style([topCorner, { pointerEvents: 'none' }]);

/** Stands in for a picture that moves until that can play, and lets the pointer through. */
export const StillInFront = style({
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  objectFit: 'contain',
  pointerEvents: 'none',
});

export const FileError = style({
  color: color.Critical.Main,
});
