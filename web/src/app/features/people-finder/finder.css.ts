import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { faint } from '../preferences/tints';

const coarse = '(pointer: coarse)';
const ring = `${config.borderWidth.B500} solid ${color.Other.FocusRing}`;
/** How far a row's highlight reaches beyond the column, clear of the pictures. */
const beyond = toRem(10);

export const Finder = style({ minWidth: 0 });

export const Field = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: toRem(6),
  minHeight: toRem(44),
  padding: `${toRem(5)} ${toRem(6)} ${toRem(5)} ${toRem(12)}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  cursor: 'text',
  selectors: { '&:focus-within': { outline: ring } },
});
export const FieldSign = style({ flexShrink: 0, marginRight: toRem(2) });
export const Input = style({
  // On its own line once those picked leave it too little of theirs.
  flex: `1 1 ${toRem(120)}`,
  minWidth: 0,
  height: toRem(32),
  padding: `0 ${toRem(2)}`,
  background: 'none',
  border: 'none',
  outline: 'none',
  color: 'inherit',
  font: 'inherit',
  fontSize: toRem(16),
  '::placeholder': { color: 'inherit', opacity: 0.6 },
});
export const Clear = style({
  flexShrink: 0,
  display: 'inline-flex',
  padding: toRem(4),
  borderRadius: config.radii.R300,
  cursor: 'pointer',
  position: 'relative',
  selectors: {
    '&:hover': { backgroundColor: faint },
    '&:focus-visible': { outline: ring },
  },
  '@media': {
    [coarse]: { '::before': { content: '', position: 'absolute', inset: toRem(-9) } },
  },
});
export const Chosen = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  maxWidth: '100%',
  minHeight: toRem(32),
  padding: `0 ${toRem(4)} 0 ${toRem(6)}`,
  borderRadius: config.radii.R400,
  backgroundColor: faint,
});

export const List = style({ margin: `${toRem(6)} -${beyond} 0` });
export const GroupName = style({
  padding: `${toRem(12)} ${beyond} ${toRem(4)}`,
  fontWeight: config.fontWeight.W600,
});
export const Row = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  minHeight: toRem(50),
  padding: `${toRem(5)} ${beyond}`,
  borderRadius: config.radii.R400,
  cursor: 'pointer',
  selectors: {
    '&[data-active=true]': { backgroundColor: faint },
    '&[aria-disabled=true]': { cursor: 'default', opacity: 0.55 },
  },
  '@media': {
    // A tap leaves a hover behind it.
    '(hover: hover)': {
      selectors: { '&:hover:not([aria-disabled=true])': { backgroundColor: faint } },
    },
  },
});
export const RowWords = style({
  flex: '1 1 0',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
});
export const Name = style({ fontSize: toRem(15), lineHeight: toRem(22) });
export const Words = style({ flexShrink: 0, opacity: config.opacity.P300 });
export const Tick = style({
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: toRem(20),
  height: toRem(20),
  borderRadius: toRem(6),
  boxShadow: `inset 0 0 0 ${toRem(1.5)} color-mix(in srgb, currentColor 60%, transparent)`,
  selectors: {
    '&[data-on=true]': {
      boxShadow: 'none',
      backgroundColor: color.Primary.Main,
      color: color.Primary.OnMain,
    },
  },
});
export const LookSign = style({ flexShrink: 0, display: 'inline-flex' });
export const LookWords = style({ minWidth: 0, overflowWrap: 'anywhere' });
export const Nobody = style({ paddingTop: toRem(18), overflowWrap: 'anywhere' });
export const Problem = style({ color: color.Critical.Main });
