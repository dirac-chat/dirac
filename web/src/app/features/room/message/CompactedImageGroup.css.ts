import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const GroupRoot = style({
  marginTop: config.space.S200,
  maxWidth: '100%',
});

export const Tile = style({
  position: 'relative',
  flexShrink: 0,
  width: toRem(300),
});

export const TileReactions = style({
  marginTop: config.space.S200,
  width: '100%',
});

export const TileOptions = style({
  position: 'absolute',
  top: config.space.S100,
  right: config.space.S100,
  zIndex: 1,
});
