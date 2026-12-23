import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** Around a strip of buttons, and what is above it, to the edges of the call. */
export const Foot = style({
  containerType: 'inline-size',
  flexShrink: 0,
  padding: config.space.S400,
});

/** The buttons of a call: in a row, and in two where they would not fit. */
export const Strip = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'center',
  gap: config.space.S400,
  width: 'fit-content',
  maxWidth: '100%',
  margin: '0 auto',
  padding: config.space.S300,
  borderRadius: config.radii.R500,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  '@container': {
    // A call less than 500 pixels wide, without the padding of `Foot`.
    '(max-width: 467px)': { flexDirection: 'column' },
  },
});

export const StripLine = style({ height: toRem(24) });

/** Where the call's screen lies: the frame itself is in the layer of the page. */
export const Place = style({ flexGrow: 1, minHeight: 0, minWidth: 0 });

/** The view of a voice room before one joins its call. */
export const Before = style({
  flexGrow: 1,
  minWidth: 0,
  minHeight: 0,
  overflowY: 'auto',
  display: 'flex',
  flexDirection: 'column',
  padding: config.space.S400,
});

export const BeforeColumn = style({
  width: '100%',
  maxWidth: toRem(382),
  margin: 'auto',
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S400,
});

export const Member = style({
  width: '100%',
  height: toRem(48),
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  padding: `0 ${config.space.S300}`,
  textAlign: 'left',
});
