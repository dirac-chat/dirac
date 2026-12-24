import { globalStyle, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, toRem } from 'folds';
import { CARD_WIDTH, UrlPreview } from './UrlPreview.css';

/** One card alone is no wider than the message. */
export const SingleUrlPreviewHolder = style({ width: '100%', minWidth: 0 });
globalStyle(`${SingleUrlPreviewHolder} .${UrlPreview}`, {
  width: `min(100%, ${CARD_WIDTH})`,
});

const beside = style([DefaultReset, { position: 'absolute', zIndex: 1 }]);

/** The clear end of a fade. Gray, and not that of `transparent`, which some browsers mix in. */
const CLEAR = 'rgba(116, 116, 116, 0)';
const fade = (to: 'left' | 'right') =>
  `linear-gradient(to ${to}, ${color.Surface.Container}, ${CLEAR})`;

/** Fades out the cards at the end of the strip where there are more. */
export const UrlPreviewHolderGradient = recipe({
  base: [beside, { width: toRem(10), height: '100%' }],
  variants: {
    position: {
      Left: { left: 0, background: fade('right') },
      Right: { right: 0, background: fade('left') },
    },
  },
});

/** Scrolls the strip on. It reaches a quarter over the end. */
export const UrlPreviewHolderBtn = recipe({
  base: beside,
  variants: {
    position: {
      Left: { left: 0, transform: 'translateX(-25%)' },
      Right: { right: 0, transform: 'translateX(25%)' },
    },
  },
});
