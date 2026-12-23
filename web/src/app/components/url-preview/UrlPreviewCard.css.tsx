import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { color, config, toRem } from 'folds';

/** One card alone is no wider than the message. */
export const SingleUrlPreviewHolder = style({
  alignItems: 'flex-start',
  maxWidth: '100%',
  minWidth: 0,
});

/** Fades out the cards at the end of the strip where there are more. */
export const UrlPreviewHolderGradient = recipe({
  base: {
    position: 'absolute',
    top: 0,
    zIndex: 1,
    width: toRem(24),
    height: '100%',
    pointerEvents: 'none',
  },
  variants: {
    position: {
      Left: {
        left: 0,
        background: `linear-gradient(to right, ${color.Surface.Container}, transparent)`,
      },
      Right: {
        right: 0,
        background: `linear-gradient(to left, ${color.Surface.Container}, transparent)`,
      },
    },
  },
});

/** Scrolls the strip on. */
export const UrlPreviewHolderBtn = recipe({
  base: {
    position: 'absolute',
    top: '50%',
    zIndex: 1,
    transform: 'translateY(-50%)',
  },
  variants: {
    position: {
      Left: { left: config.space.S200 },
      Right: { right: config.space.S200 },
    },
  },
});
