import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const Header = style({
  paddingLeft: config.space.S400,
  paddingRight: config.space.S300,
  flexShrink: 0,
  gap: config.space.S200,
});

export const Emojis = style({
  display: 'grid',
  gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${toRem(140)}), 1fr))`,
  padding: config.space.S200,
  gap: config.space.S200,
});
