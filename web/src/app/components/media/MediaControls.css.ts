import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, toRem, vars } from 'folds';

/** What a slider looks like; the input that takes the presses lies unseen over it. */
export const Slider = style([DefaultReset, { position: 'relative' }]);

export const VolumeSlider = style({ flexShrink: 0, width: toRem(48) });

/** As wide as the slider, and moved with its value: the thumb at its start goes along. */
export const ThumbRail = style([
  DefaultReset,
  {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    pointerEvents: 'none',
    transform: 'translateX(calc(var(--at) * 100%))',
  },
]);

const THUMB_WIDTH = 12;

export const Thumb = style({
  marginLeft: toRem(-THUMB_WIDTH / 2),
  // Brought into sight at the start, it brings the edge of the card along.
  scrollMarginLeft: toRem(THUMB_WIDTH),
  selectors: {
    // The input has the focus, and the thumb shows it.
    [`${Slider}:has(:focus-visible) &`]: { outline: vars.outline.FocusRing },
  },
});

export const SliderInput = style({
  position: 'absolute',
  // The thumb reaches over each end by half of its width.
  inset: `${toRem(-2)} ${toRem(-THUMB_WIDTH / 2)}`,
  width: `calc(100% + ${toRem(THUMB_WIDTH)})`,
  height: `calc(100% + ${toRem(4)})`,
  margin: 0,
  opacity: 0,
  cursor: 'pointer',
  appearance: 'none',
  touchAction: 'none',
  ':active': { cursor: 'grabbing' },
});
const inputThumb = {
  width: toRem(THUMB_WIDTH),
  height: toRem(THUMB_WIDTH),
  border: 0,
  appearance: 'none',
  cursor: 'inherit',
} as const;
globalStyle(`${SliderInput}::-webkit-slider-thumb`, inputThumb);
globalStyle(`${SliderInput}::-moz-range-thumb`, inputThumb);
