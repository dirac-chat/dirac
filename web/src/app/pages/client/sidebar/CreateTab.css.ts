import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { diracColor } from '../../../../colors.css';

/** What is added to the account chosen, apart from Add Account, which adds to none. */
export const Card = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  padding: config.space.S200,
  borderRadius: config.radii.R500,
  backgroundColor: color.SurfaceVariant.Container,
});

export const Choices = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S300,
  padding: config.space.S200,
});

export const Choice = style({
  position: 'relative',
  flexShrink: 0,
  width: toRem(48),
  height: toRem(48),
  padding: toRem(3),
  border: 'none',
  borderRadius: toRem(13),
  outline: 'none',
  background: 'none',
  cursor: 'pointer',
  selectors: {
    '&[aria-checked=true]': { boxShadow: `inset 0 0 0 ${toRem(2)} ${diracColor.RailMarker}` },
    '&:focus-visible': { outline: `${toRem(2)} solid ${color.Other.FocusRing}` },
  },
});

export const AddTo = style({
  padding: `0 ${config.space.S200} ${config.space.S100}`,
});

/** Tall enough for a finger. */
export const AddAccount = style({
  selectors: {
    '&&': { height: toRem(48), marginTop: config.space.S300 },
  },
});
