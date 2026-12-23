import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { faint, hairline } from './tints';
import { narrow } from './width.css';

// The grid of what notifies: a line per kind, a column per level.
export const Grid = style({
  display: 'grid',
  gridTemplateColumns: `minmax(0, 1fr) repeat(var(--levels), ${toRem(76)})`,
  alignItems: 'stretch',
  selectors: { '&[data-disabled]': { opacity: config.opacity.Disabled } },
  '@container': {
    [narrow]: { gridTemplateColumns: `minmax(0, 1fr) repeat(var(--levels), ${toRem(50)})` },
  },
});

export const GridHead = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: toRem(3),
  padding: `${toRem(4)} 0 ${toRem(8)}`,
  textAlign: 'center',
  opacity: 0.8,
});

export const GridGroup = style({
  gridColumn: '1 / -1',
  padding: `${toRem(14)} 0 ${toRem(4)}`,
  borderTop: `1px solid ${hairline}`,
  opacity: config.opacity.P300,
});

export const GridName = style({
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'center',
  padding: `${toRem(8)} ${toRem(8)} ${toRem(8)} 0`,
  minHeight: toRem(44),
  borderTop: `1px solid ${hairline}`,
});

// A line is a group of its own whose parts stand in the grid.
export const GridLine = style({ display: 'contents' });

export const GridCell = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderTop: `1px solid ${hairline}`,
  cursor: 'pointer',
  selectors: {
    '&:hover': { backgroundColor: faint },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}`, outlineOffset: toRem(-2) },
  },
});

export const GridNote = style({
  gridColumn: '1 / -1',
  padding: `${toRem(10)} 0`,
  borderTop: `1px solid ${hairline}`,
});

export const Dot = style({
  width: toRem(18),
  height: toRem(18),
  borderRadius: '50%',
  boxShadow: `inset 0 0 0 ${toRem(1.5)} color-mix(in srgb, currentColor 42%, transparent)`,
  selectors: {
    '[aria-checked=true] > &': {
      boxShadow: `inset 0 0 0 ${toRem(5.5)} ${color.Primary.Main}`,
    },
    // Half of what the line joins has this level.
    '[data-half=true] > &': {
      boxShadow: `inset 0 0 0 ${toRem(3)} ${color.Primary.Main}`,
    },
    // What holds when nothing is chosen here: a small gray dot in the ring.
    '[data-usual=true] > &': {
      background: `radial-gradient(circle, color-mix(in srgb, currentColor 48%, transparent) 0 ${toRem(
        4
      )}, transparent ${toRem(4.6)})`,
    },
  },
});
