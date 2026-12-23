import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const CutoutCard = style({
  // Its color is the surface's own (`ContainerColor`).
  borderWidth: config.borderWidth.B300,
  borderStyle: 'solid',
  borderRadius: config.radii.R300,
  overflow: 'hidden',
});
