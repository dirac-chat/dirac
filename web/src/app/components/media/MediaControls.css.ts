import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

const THUMB = toRem(16);

/** What a slider looks like; the input that takes the presses lies unseen over it. */
export const Slider = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    height: toRem(24),
    minWidth: 0,
    flexGrow: 1,
    borderRadius: config.radii.R300,
    selectors: {
      '&:has(:focus-visible)': {
        outline: `${config.borderWidth.B500} solid ${color.Secondary.MainLine}`,
      },
    },
  },
]);

export const SliderTrack = style({
  width: '100%',
});

export const SliderThumb = style([
  DefaultReset,
  {
    position: 'absolute',
    width: THUMB,
    height: THUMB,
    left: `calc((100% - ${THUMB}) * var(--slider-at))`,
    borderRadius: config.radii.Pill,
    backgroundColor: color.Secondary.Container,
    border: `${config.borderWidth.B500} solid ${color.Secondary.OnContainer}`,
    pointerEvents: 'none',
  },
]);

export const SliderInput = style({
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  margin: 0,
  opacity: 0,
  cursor: 'pointer',
  appearance: 'none',
});
const inputThumb = { width: THUMB, height: THUMB, border: 0, appearance: 'none' } as const;
globalStyle(`${SliderInput}::-webkit-slider-thumb`, inputThumb);
globalStyle(`${SliderInput}::-moz-range-thumb`, inputThumb);

export const VolumeSlider = style({
  flexGrow: 0,
  flexShrink: 1,
  width: toRem(72),
});

/** Times are as wide as each other: the words beside them stand still. */
export const Time = style({
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
});
