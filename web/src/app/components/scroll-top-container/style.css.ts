import { keyframes, style } from '@vanilla-extract/css';
import { config } from 'folds';

const comeIn = keyframes({
  from: { transform: 'translate(-50%, -100%) scale(0)' },
});

export const scrollTopContainer = style({
  position: 'absolute',
  top: config.space.S200,
  left: '50%',
  transform: 'translateX(-50%)',
  zIndex: config.zIndex.Z100,
  animation: `${comeIn} 100ms`,
});
