import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Place = style({
  display: 'flex',
  justifyContent: 'center',
  alignItems: 'center',
  padding: `0 ${config.space.S400} ${config.space.S400}`,
});

/** As high as the button it takes the place of. */
export const Kept = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minHeight: toRem(32),
});

export const Panel = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S300,
  width: '100%',
  maxWidth: toRem(280),
});

export const Buttons = style({ display: 'flex', gap: config.space.S200 });

export const Near = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  padding: config.space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
export const Pair = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S200 });
export const One = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S100,
  width: toRem(88),
  textAlign: 'center',
  overflowWrap: 'anywhere',
});
export const Face = style({ width: toRem(56), height: toRem(56), objectFit: 'contain' });
