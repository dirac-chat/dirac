import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Gap = style({
  height: 0,
  transition: 'height 140ms ease',
});

export const GapActive = style({
  height: toRem(36),
});

/** The row being dragged: still in the page, with no room of its own. */
export const Dragged = style({
  height: 0,
  overflow: 'hidden',
  opacity: 0,
});

export const Placeholder = style({
  height: '100%',
  borderRadius: config.radii.R400,
  border: `${config.borderWidth.B300} dashed ${color.Primary.ContainerLine}`,
  background: color.Primary.Container,
  boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.Primary.ContainerLine}`,
  opacity: config.opacity.P400,
});
