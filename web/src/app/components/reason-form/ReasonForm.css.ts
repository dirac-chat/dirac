import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Head = style({
  justifyContent: 'space-between',
  gap: config.space.S200,
  padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
  borderBottomWidth: config.borderWidth.B300,
});

export const Body = style({ padding: config.space.S400 });
