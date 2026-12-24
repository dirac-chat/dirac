import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

/** What a sent file stands in, as wide as every other one. */
export const Frame = style({
  display: 'inline-flex',
  flexDirection: 'column',
  width: toRem(300),
  maxWidth: '100%',
  borderRadius: config.radii.R400,
  overflow: 'hidden',
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});

/** Sets it off from a ground of its own color. */
export const FrameLine = style({
  boxShadow: `inset 0 0 0 ${config.borderWidth.B300} ${color.SurfaceVariant.ContainerLine}`,
});

/** The line with the type and the name. */
export const TopLine = style({
  display: 'flex',
  flexShrink: 0,
  padding: config.space.S300,
});

/**
 * What does not fit scrolls under the line with the name, which stays. It begins
 * within that line's padding, so that the ring of a button at its top is whole.
 */
export const Below = style({
  display: 'flex',
  flexDirection: 'column',
  marginTop: `calc(-1 * ${config.space.S100})`,
  padding: `${config.space.S100} ${config.space.S300} ${config.space.S300}`,
  overflow: 'hidden',
});

/** Has its size before anything has loaded, and cuts off what is larger. */
export const Tile = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    maxWidth: '100%',
    overflow: 'hidden',
  },
]);
