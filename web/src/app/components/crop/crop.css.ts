import { style, styleVariants } from '@vanilla-extract/css';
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

// Each frame's place in the stage, in percent of the stage's width: around it
// there is room for what the frame leaves out.
export const PLACES = {
  banner: { left: 5, top: 7, width: 90, stage: 54 },
  picture: { left: 20, top: 5, width: 60, stage: 70 },
};
const inStage = ({ left, top, width, stage }: (typeof PLACES)['banner']) => ({
  left: `${left}%`,
  width: `${width}%`,
  top: `${(top / stage) * 100}%`,
});

const Stage = style({
  position: 'relative',
  isolation: 'isolate',
  overflow: ['hidden', 'clip'],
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
export const Stages = styleVariants({
  banner: [Stage, { aspectRatio: `100 / ${PLACES.banner.stage}` }],
  picture: [
    Stage,
    {
      alignSelf: 'center',
      aspectRatio: `100 / ${PLACES.picture.stage}`,
      // In a low window it leaves room for the buttons.
      width: `max(${toRem(160)}, min(100%, (100vh - ${toRem(260)}) * ${
        100 / PLACES.picture.stage
      }))`,
    },
  ],
});
export const Photo = style({ position: 'absolute', maxWidth: 'none', pointerEvents: 'none' });
const Frame = style({
  position: 'absolute',
  boxShadow: '0 0 0 1px rgb(255 255 255 / 85%), 0 0 0 100vmax rgb(0 0 0 / 62%)',
  pointerEvents: 'none',
});
export const Frames = styleVariants({
  banner: [Frame, inStage(PLACES.banner), { aspectRatio: '3 / 1' }],
  // Rounded as the pictures of people, rooms and spaces are.
  picture: [Frame, inStage(PLACES.picture), { aspectRatio: '1', borderRadius: '25%' }],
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
