import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { hairline } from '../tints';

// Pictures of the themes.
export const Tiles = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
  gap: config.space.S300,
  maxWidth: toRem(560),
  padding: `${toRem(8)} 0 ${toRem(12)}`,
});

export const Tile = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  cursor: 'pointer',
  textAlign: 'center',
  minWidth: 0,
});

export const TilePicture = style({
  display: 'block',
  width: '100%',
  aspectRatio: '16 / 10',
  borderRadius: toRem(10),
  overflow: 'hidden',
  boxShadow: `0 0 0 1px ${hairline}`,
  selectors: {
    'button:hover > &': { boxShadow: `0 0 0 2px ${hairline}` },
    // Of the same weight as the rule above, and after it: the ring stays under the pointer.
    'button[aria-checked=true] > &': {
      boxShadow: `0 0 0 2px ${color.Surface.Container}, 0 0 0 4px ${color.Primary.Main}`,
    },
    'button:focus-visible > &': {
      outline: `2px solid ${color.Other.FocusRing}`,
      outlineOffset: toRem(5),
    },
  },
});

export const Preview = style({
  margin: `${toRem(6)} 0 ${toRem(10)}`,
  padding: `${toRem(4)} 0 ${toRem(14)}`,
  borderRadius: toRem(10),
  overflow: 'hidden',
  boxShadow: `inset 0 0 0 1px ${hairline}`,
  backgroundColor: color.Surface.Container,
});

export const PreviewHead = style({
  display: 'flex',
  justifyContent: 'space-between',
  gap: config.space.S300,
});

// The parts a date's pattern is made of.
export const Tokens = style({
  display: 'grid',
  gridTemplateColumns: `repeat(auto-fill, minmax(${toRem(150)}, 1fr))`,
  gap: `${toRem(4)} ${toRem(16)}`,
  margin: 0,
  padding: `${toRem(4)} 0 0`,
});
export const Token = style({ display: 'flex', gap: toRem(8), margin: 0 });
export const TokenName = style({ minWidth: toRem(52), fontFamily: 'monospace' });
