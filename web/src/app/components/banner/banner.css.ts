import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const focus = `2px solid ${color.Other.FocusRing}`;
const sheet = '[data-sheet=true] &';

export const Box = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(16),
  padding: toRem(20),
  outline: 'none',
});

export const Title = style({
  margin: 0,
  fontSize: toRem(18),
  lineHeight: toRem(24),
  fontWeight: config.fontWeight.W600,
});

// The frame's place in the stage, in percent of the stage's width: at both
// sides and below there is room for what the frame leaves out.
export const FRAME = { left: 5, top: 7, width: 90, stage: 54 };

export const Stage = style({
  position: 'relative',
  isolation: 'isolate',
  overflow: ['hidden', 'clip'],
  aspectRatio: `100 / ${FRAME.stage}`,
  borderRadius: toRem(10),
  backgroundColor: '#111',
  cursor: 'grab',
  touchAction: 'none',
  userSelect: 'none',
  selectors: {
    '&:active': { cursor: 'grabbing' },
    '&[data-fixed=true]': { cursor: 'default' },
    '&:focus-visible': { outline: focus, outlineOffset: toRem(2) },
  },
});
export const Photo = style({ position: 'absolute', maxWidth: 'none', pointerEvents: 'none' });
export const Frame = style({
  position: 'absolute',
  left: `${FRAME.left}%`,
  width: `${FRAME.width}%`,
  top: `${(FRAME.top / FRAME.stage) * 100}%`,
  aspectRatio: '3 / 1',
  boxShadow: '0 0 0 1px rgb(255 255 255 / 85%), 0 0 0 100vmax rgb(0 0 0 / 62%)',
  pointerEvents: 'none',
});
export const Fill = style({
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  objectFit: 'cover',
});
/** Where the person's picture will cover the banner. */
export const Person = style({
  position: 'absolute',
  // As on the card: 84 of its 340 pixels, 30 of them over the banner.
  left: `${(14 / 340) * 100}%`,
  top: `${(1 - 30 / (340 / 3)) * 100}%`,
  width: `${(84 / 340) * 100}%`,
  aspectRatio: '1',
  borderRadius: '25%',
  overflow: 'hidden',
  boxShadow: `0 0 0 ${toRem(4)} ${color.Surface.Container}`,
});

const track = {
  height: toRem(4),
  borderRadius: toRem(2),
  backgroundColor: 'color-mix(in srgb, currentColor 24%, transparent)',
};
const thumb = {
  width: toRem(18),
  height: toRem(18),
  borderRadius: '50%',
  backgroundColor: 'var(--dirac-accent)',
};
export const Zoom = style({ display: 'flex', alignItems: 'center', gap: toRem(12) });
export const Slider = style({
  flex: '1 1 0',
  minWidth: 0,
  height: toRem(32),
  margin: 0,
  padding: 0,
  appearance: 'none',
  background: 'none',
  cursor: 'pointer',
  selectors: {
    '&:disabled': { cursor: 'default', opacity: config.opacity.Disabled },
    '&:focus-visible': { outline: focus, outlineOffset: toRem(2), borderRadius: toRem(6) },
    '&::-webkit-slider-runnable-track': track,
    '&::-moz-range-track': track,
    '&::-webkit-slider-thumb': { ...thumb, appearance: 'none', marginTop: toRem(-7) },
    '&::-moz-range-thumb': { ...thumb, border: 0 },
  },
});

export const Problem = style({ color: color.Critical.Main, overflowWrap: 'anywhere' });
export const Foot = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: toRem(10),
});
/** How far it is: before the buttons, and above them where they fill the line. */
export const Step = style({
  marginRight: 'auto',
  fontVariantNumeric: 'tabular-nums',
  selectors: { [sheet]: { flexBasis: '100%' }, [`${sheet}:empty`]: { display: 'none' } },
});
/** On a sheet both share its width, as high as a thumb needs. */
export const FootAct = style({
  selectors: { [sheet]: { flex: '1 1 0', minHeight: toRem(48) } },
});
