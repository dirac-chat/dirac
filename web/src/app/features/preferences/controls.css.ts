import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { LARGE_TEXT } from '../../utils/textScale';
import { hairline, step } from './tints';

// Two or three choices side by side.
export const Segments = style({
  display: 'inline-flex',
  flexWrap: 'wrap',
  maxWidth: '100%',
  padding: toRem(3),
  gap: toRem(2),
  borderRadius: toRem(9),
  backgroundColor: color.SurfaceVariant.Container,
});

export const Segment = style({
  padding: `${toRem(5)} ${toRem(12)}`,
  borderRadius: toRem(6),
  cursor: 'pointer',
  textAlign: 'center',
  opacity: 0.78,
  selectors: {
    '&:hover': { opacity: 1 },
    '&[aria-checked=true]': { opacity: 1, backgroundColor: step },
    '&[aria-disabled=true]': { opacity: 0.3, cursor: 'default' },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
  '@media': { '(pointer: coarse)': { padding: `${toRem(8)} ${toRem(12)}` } },
});

export const Stepper = style([Segments, { flexWrap: 'nowrap', alignItems: 'center' }]);

export const Step = style([
  Segment,
  { display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: toRem(28) },
]);

export const StepValue = style({ minWidth: toRem(52), textAlign: 'center' });

export const Plain = style({ opacity: 0.86, textAlign: 'right' });

export const Field = style({ width: toRem(280), maxWidth: '100%' });

// Text of several lines, as wide as its place; it grows by its corner.
export const Lines = style({ flexBasis: '100%', display: 'flex', flexDirection: 'column' });
globalStyle(`${Lines} textarea::-webkit-resizer`, {
  borderColor: 'color-mix(in srgb, currentColor 30%, transparent)',
});

export const Flag = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  height: config.size.X300,
  padding: `0 ${toRem(10)}`,
  borderRadius: config.radii.R400,
  boxShadow: `inset 0 0 0 1px ${hairline}`,
  cursor: 'pointer',
  opacity: 0.72,
  selectors: {
    '&:hover': { opacity: 1 },
    '&[aria-pressed=true]': { opacity: 1, backgroundColor: step, boxShadow: 'none' },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
});

export const TextValue = style({
  minWidth: 0,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
});
export const TextNote = style({ flexBasis: '100%' });
export const Problem = style({ flexBasis: '100%', color: color.Critical.Main });

// The field over a list too long to read through.
export const ManyFind = style({
  padding: config.space.S200,
  borderBottom: `1px solid ${hairline}`,
});

export const WideField = style({ padding: `${config.space.S200} 0` });

/** The button of a menu grows with what is chosen, on two lines, or as many as large text takes. */
export const Opener = style({
  selectors: {
    // Before the height that Folds gives it.
    '&&': {
      height: 'auto',
      minHeight: toRem(32),
      paddingBlock: config.space.S100,
    },
  },
});

export const Chosen = style({
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  selectors: { [`.${LARGE_TEXT} &`]: { display: 'block', overflow: 'visible' } },
  textAlign: 'start',
});
