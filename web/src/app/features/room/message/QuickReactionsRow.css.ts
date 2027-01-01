import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const Row = style({ padding: config.space.S200 });

export const Reaction = style({
  flexShrink: 0,
  width: toRem(32),
  height: toRem(32),
  padding: 0,
});
