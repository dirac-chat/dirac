import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Replaced = style({
  alignItems: 'center',
  gap: config.space.S600,
  padding: config.space.S200,
  paddingLeft: config.space.S400,
});

export const Words = style({
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  minWidth: 0,
});
