import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const Frame = style({
  width: toRem(380),
  maxWidth: `calc(100vw - ${toRem(32)})`,
  outline: 'none',
});

export const Body = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(12),
  padding: toRem(20),
});

export const Title = style({ fontWeight: config.fontWeight.W600, overflowWrap: 'anywhere' });

export const Acts = style({
  display: 'flex',
  justifyContent: 'flex-end',
  gap: toRem(10),
  // On a sheet at the foot of the page the two share its width, for a thumb.
  selectors: { '&[data-wide=true]': { display: 'grid', gridTemplateColumns: '1fr 1fr' } },
});
