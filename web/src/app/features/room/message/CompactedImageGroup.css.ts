import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const GroupRoot = style({
  marginTop: config.space.S200,
  maxWidth: '100%',
});

export const Tile = style({
  position: 'relative',
  flexShrink: 0,
});

export const TileOptions = style({
  position: 'absolute',
  top: config.space.S100,
  right: config.space.S100,
  zIndex: 1,
});
