import { style } from '@vanilla-extract/css';
import { color } from 'folds';

export const TimelineHandoff = style({
  position: 'absolute',
  inset: 0,
  overflow: 'hidden',
  zIndex: 2,
  background: color.Surface.Container,
  selectors: { '&:empty': { display: 'none' } },
});
