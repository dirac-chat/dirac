import { recipe } from '@vanilla-extract/recipes';
import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, toRem } from 'folds';

import { UrlPreview } from './UrlPreview.css';

// A lone preview renders as a plain block instead of the horizontal carousel
// (no scroll, no "next" arrow — that machinery only makes sense for multiple
// cards). Fill the available message width so the card can shrink below its
// fixed 400px on narrow/mobile viewports instead of overflowing and triggering
// the scroll arrows.
export const SingleUrlPreviewHolder = style({
  width: '100%',
  minWidth: 0,
});
globalStyle(`${SingleUrlPreviewHolder} .${UrlPreview}`, {
  width: '100%',
  maxWidth: toRem(400),
});

export const UrlPreviewHolderGradient = recipe({
  base: [
    DefaultReset,
    {
      position: 'absolute',
      height: '100%',
      width: toRem(10),
      zIndex: 1,
    },
  ],
  variants: {
    position: {
      Left: {
        left: 0,
        background: `linear-gradient(to right,${color.Surface.Container} , rgba(116,116,116,0))`,
      },
      Right: {
        right: 0,
        background: `linear-gradient(to left,${color.Surface.Container} , rgba(116,116,116,0))`,
      },
    },
  },
});
export const UrlPreviewHolderBtn = recipe({
  base: [
    DefaultReset,
    {
      position: 'absolute',
      zIndex: 1,
    },
  ],
  variants: {
    position: {
      Left: {
        left: 0,
        transform: 'translateX(-25%)',
      },
      Right: {
        right: 0,
        transform: 'translateX(25%)',
      },
    },
  },
});
