import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** How much of the way to answering the swipe has come, 0 to 1. */
export const SwipeProgress = '--swipe-progress';

/** A place at the right edge of the row, under what the row shows. */
export const SwipeReplySlot = style({
  position: 'absolute',
  right: config.space.S400,
  width: 0,
  height: 0,
  zIndex: -1,
  pointerEvents: 'none',
});

export const SwipeReplyIcon = style({
  position: 'absolute',
  top: toRem(-17),
  right: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: toRem(34),
  height: toRem(34),
  borderRadius: '50%',
  color: color.SurfaceVariant.OnContainer,
  backgroundColor: color.SurfaceVariant.Container,
  // Nothing for the first quarter of the way, then in by the threshold.
  opacity: `calc((var(${SwipeProgress}) - 0.25) * 1.5)`,
  transform: `scale(calc(0.5 + var(${SwipeProgress}) * 0.35))`,
  transition: 'color 120ms, background-color 120ms, opacity 80ms linear, transform 80ms linear',
  selectors: {
    '[data-armed="true"] > &': {
      color: color.Primary.OnMain,
      backgroundColor: color.Primary.Main,
      opacity: 1,
      transform: 'scale(1.1)',
      transition:
        'color 120ms, background-color 120ms, opacity 80ms, transform 180ms cubic-bezier(0.3, 1.8, 0.5, 1)',
    },
    // Let go: it keeps its look and fades as the message comes back over it.
    '[data-leaving="true"] > &': {
      opacity: 0,
      transition: 'opacity 160ms',
    },
  },
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      transform: 'none',
      transition: 'none',
      selectors: {
        '[data-armed="true"] > &': { transform: 'none', transition: 'none' },
      },
    },
  },
});
