import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { faint, hairline } from './tints';
import { narrow, pageWidth } from './width.css';

// Only letters larger than usual make a phone's page this narrow.
const squeezed = `${pageWidth} (max-width: 17rem)`;

// Where the names would be squeezed beside the columns, they stand over them.
const cramped = `${pageWidth} (max-width: ${344 / 16}rem)`;
const crampedWithUsual = `${pageWidth} (max-width: ${396 / 16}rem)`;

// The grid of what notifies: a line per kind, a column per level.
export const Grid = style({
  display: 'grid',
  gridTemplateColumns: `minmax(0, 1fr) repeat(var(--levels), ${toRem(76)})`,
  alignItems: 'stretch',
  selectors: { '&[data-disabled]': { opacity: config.opacity.Disabled } },
  '@container': {
    [narrow]: { gridTemplateColumns: `minmax(0, 1fr) repeat(var(--levels), ${toRem(50)})` },
    [cramped]: { gridTemplateColumns: 'repeat(var(--levels), minmax(0, 1fr))' },
  },
});

export const GridWithUsual = style([
  Grid,
  {
    '@container': {
      [crampedWithUsual]: { gridTemplateColumns: 'repeat(var(--levels), minmax(0, 1fr))' },
    },
  },
]);

/** What a line's name and cells, and the place over the names, are once they stand so. */
const over = (part: 'corner' | 'name' | 'cell') => {
  const styles = {
    corner: { display: 'none' },
    name: { gridColumn: '1 / -1', minHeight: 0, padding: `${toRem(8)} 0 0` },
    cell: { borderTop: 'none', minHeight: toRem(40) },
  }[part];
  return {
    [cramped]: styles,
    [crampedWithUsual]: { selectors: { [`${GridWithUsual} &`]: styles } },
  };
};

export const GridCorner = style({ '@container': over('corner') });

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
// With large letters on a phone the words of five columns would run into one another.
globalStyle(`${GridHead} > span`, {
  '@container': { [squeezed]: { fontSize: '4cqi' } },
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
  '@container': over('name'),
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
  '@container': over('cell'),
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
  '@media': {
    // A contrast theme takes the shadows that the rings are drawn with.
    '(forced-colors: active)': {
      border: `${toRem(1.5)} solid ButtonText`,
      selectors: {
        '[aria-checked=true] > &': { backgroundColor: 'Highlight' },
        '[data-half=true] > &': { borderLeft: `${toRem(9)} solid Highlight` },
        '[data-usual=true] > &': { borderStyle: 'double', borderWidth: toRem(4) },
      },
    },
  },
});
