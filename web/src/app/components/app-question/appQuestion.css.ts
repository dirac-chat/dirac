import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { faint, hairline } from '../../features/preferences/tints';

const ring = `${config.borderWidth.B500} solid ${color.Other.FocusRing}`;

export const Frame = style({
  width: toRem(440),
  maxWidth: `calc(100vw - ${toRem(32)})`,
  maxHeight: `calc(100% - ${toRem(32)})`,
  outline: 'none',
});

/** The whole of the small window, whose edge the system may not draw. */
export const SmallFrame = style({
  boxSizing: 'border-box',
  width: '100%',
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  boxShadow: `inset 0 0 0 1px ${hairline}`,
  outline: 'none',
  userSelect: 'none',
});

export const Body = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(12),
  minHeight: 0,
  padding: toRem(20),
});

export const Head = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(10),
  flexShrink: 0,
});
// Nothing in it takes the pointer: in the small window it moves the window.
globalStyle(`${Head} > *`, { pointerEvents: 'none' });
export const Title = style({
  minWidth: 0,
  fontWeight: config.fontWeight.W600,
  overflowWrap: 'anywhere',
});

export const Words = style({ overflowWrap: 'anywhere' });

export const Notes = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(8),
  minHeight: toRem(40),
  maxHeight: toRem(300),
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  padding: `${toRem(12)} ${toRem(14)}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  boxShadow: `inset 0 0 0 1px ${hairline}`,
  overflowWrap: 'anywhere',
  selectors: { '&:focus-visible': { outline: ring, outlineOffset: toRem(-2) } },
});
globalStyle(`${Notes} > *`, { flexShrink: 0 });
export const NotesTitle = style({
  fontWeight: config.fontWeight.W600,
  selectors: { '&:not(:first-child)': { marginTop: toRem(6) } },
});
export const List = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(4),
  margin: 0,
  paddingLeft: toRem(18),
  listStyle: 'disc',
});
export const Code = style({
  padding: `0 ${toRem(4)}`,
  borderRadius: toRem(4),
  backgroundColor: faint,
});

export const Acts = style({
  display: 'flex',
  flexShrink: 0,
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  gap: toRem(10),
});
