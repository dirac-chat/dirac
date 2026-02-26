import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const GroupRoot = style({
  marginTop: config.space.S200,
  maxWidth: '100%',
});

export const Tile = style({
  position: 'relative',
  flexShrink: 0,
  width: toRem(300),
});

const TileHighlightAnimation = keyframes({
  '0%': {
    boxShadow: `inset 0 0 0 ${toRem(2)} ${color.Primary.Main}`,
  },
  '50%': {
    boxShadow: `inset 0 0 0 ${toRem(2)} ${color.Primary.ContainerActive}`,
  },
  '100%': {
    boxShadow: `inset 0 0 0 ${toRem(2)} ${color.Primary.Main}`,
  },
});

export const TileHighlight = style({
  borderRadius: config.radii.R400,
  animation: `${TileHighlightAnimation} 2000ms ease-in-out`,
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
