import { style } from '@vanilla-extract/css';
import { DefaultReset, config } from 'folds';

export const Reactions = style([
  DefaultReset,
  { display: 'flex', flexWrap: 'wrap', gap: config.space.S200 },
]);
