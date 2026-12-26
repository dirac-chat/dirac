import { style } from '@vanilla-extract/css';
import { DefaultReset, config, toRem } from 'folds';

/** Where a line of words will stand. */
export const Line = style([
  DefaultReset,
  { width: '100%', height: toRem(16), borderRadius: config.radii.R300 },
]);
/** Where a picture will. */
export const Picture = style([
  DefaultReset,
  { width: toRem(36), height: toRem(36), borderRadius: '25%' },
]);
/** Lines above each other, as far below the top as words are. */
export const Lines = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  paddingTop: toRem(3),
});
/** Name and time, as a message has them. */
export const Head = style({
  display: 'flex',
  justifyContent: 'space-between',
  gap: config.space.S200,
});
export const Beside = style({ display: 'flex', gap: config.space.S200 });
