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
    boxShadow: `0 0 0 ${toRem(0)} ${color.Primary.Main}`,
    backgroundColor: 'transparent',
    opacity: 0,
  },
  '25%': {
    boxShadow: `0 0 0 ${toRem(3)} ${color.Primary.Main}`,
    backgroundColor: color.Primary.Container,
    opacity: 0.45,
  },
  '100%': {
    boxShadow: `0 0 0 ${toRem(0)} ${color.Primary.Main}`,
    backgroundColor: 'transparent',
    opacity: 0,
  },
});

export const TileHighlight = style({
  selectors: {
    '&::after': {
      content: '',
      position: 'absolute',
      inset: 0,
      borderRadius: config.radii.R400,
      pointerEvents: 'none',
      zIndex: 2,
      animation: `${TileHighlightAnimation} 450ms ease-out`,
      animationIterationCount: 4,
    },
  },
});

export const TileReactions = style({
  marginTop: config.space.S200,
  width: '100%',
});

export const TileOptions = style({
  position: 'absolute',
  top: config.space.S100,
  right: config.space.S100,
  zIndex: 3,
});
