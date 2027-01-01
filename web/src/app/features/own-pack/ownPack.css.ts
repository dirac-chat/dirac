import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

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

/** As high with words in it as without. */
export const Near = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  height: toRem(56),
});
export const NearWords = style({ display: 'flex', flexDirection: 'column', minWidth: 0 });
export const Face = style({
  flexShrink: 0,
  width: toRem(40),
  height: toRem(40),
  objectFit: 'contain',
});
