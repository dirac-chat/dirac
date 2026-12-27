import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Modes = style({ width: '100%' });
export const Mode = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  width: '100%',
  padding: `${toRem(8)} 0`,
  textAlign: 'left',
  cursor: 'pointer',
  selectors: {
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}`, borderRadius: toRem(6) },
  },
});
export const Words = style({
  flex: '1 1 0',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
});
