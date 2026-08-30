import { style } from '@vanilla-extract/css';
import { DefaultReset, config } from 'folds';

export const RelativeBase = style([
  DefaultReset,
  {
    position: 'relative',
    width: '100%',
    height: '100%',
  },
]);

export const AbsoluteContainer = style([
  DefaultReset,
  {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    height: '100%',
  },
]);

export const AbsoluteFooter = style([
  DefaultReset,
  {
    position: 'absolute',
    pointerEvents: 'none',
    bottom: config.space.S100,
    left: config.space.S100,
    right: config.space.S100,
  },
]);

export const DeveloperSize = style([
  DefaultReset,
  {
    position: 'absolute',
    pointerEvents: 'none',
    top: config.space.S100,
    left: config.space.S100,
  },
]);

// Hover-only hide control. Top-left so it never collides with the compacted
// image group's options button (top-right, zIndex 3); the developer size badge
// shares this corner but hides itself while hovered.
export const HideCorner = style([
  DefaultReset,
  {
    position: 'absolute',
    top: config.space.S100,
    left: config.space.S100,
    zIndex: 1,
  },
]);

export const Blur = style([
  DefaultReset,
  {
    filter: 'blur(44px)',
  },
]);
