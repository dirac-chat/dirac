import { style } from '@vanilla-extract/css';
import { DefaultReset, config } from 'folds';

export const Box = style([DefaultReset, { width: '100%' }]);
/** The buttons below the field. */
export const Actions = style({
  display: 'flex',
  alignItems: 'flex-end',
  justifyContent: 'space-between',
  gap: config.space.S100,
  padding: `0 ${config.space.S200} ${config.space.S200}`,
});
export const Group = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
});
