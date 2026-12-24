import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { faint, hairline } from '../../preferences/tints';

const coarse = '(pointer: coarse)';
const inSheet = '[data-vaul-drawer] &';
const pad = toRem(12);

export const BOX_HEIGHT = '--pick-height';

/** A box that offers what a filter can be: its field on top, a list below. */
export const Box = style({
  display: 'flex',
  flexDirection: 'column',
  width: toRem(320),
  maxHeight: `var(${BOX_HEIGHT})`,
  overflow: 'hidden',
  // A sheet has its own height, and scrolls as a whole.
  selectors: { [inSheet]: { maxHeight: 'none', overflow: 'visible' } },
});
export const Frame = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minHeight: 0,
});
/** Stays in sight where a sheet scrolls as a whole. */
export const Head = style({
  position: 'sticky',
  top: 0,
  zIndex: 1,
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(8),
  padding: `${pad} ${pad} ${toRem(4)}`,
  backgroundColor: color.Surface.Container,
  selectors: { [inSheet]: { gap: pad, padding: `${toRem(4)} ${toRem(16)} ${toRem(8)}` } },
});

export const Field = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: toRem(8),
  minHeight: toRem(44),
  maxHeight: toRem(132),
  overflowY: 'auto',
  padding: `${toRem(5)} ${toRem(6)} ${toRem(5)} ${pad}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  cursor: 'text',
  selectors: {
    '&:focus-within': { outline: `${config.borderWidth.B500} solid ${color.Other.FocusRing}` },
  },
});
export const FieldSign = style({ flexShrink: 0 });
/** Beside what stands in the field, in one line as long as it goes. */
export const Input = style({
  flex: `1 1 ${toRem(90)}`,
  minWidth: 0,
  height: toRem(32),
  padding: `0 0 0 ${toRem(2)}`,
  background: 'none',
  border: 'none',
  outline: 'none',
  color: 'inherit',
  font: 'inherit',
  fontSize: toRem(16),
  '::placeholder': { color: 'inherit', opacity: 0.62 },
});
export const InField = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  maxWidth: toRem(220),
  height: toRem(32),
  padding: `0 ${toRem(4)} 0 ${toRem(6)}`,
  borderRadius: toRem(8),
  backgroundColor: color.SurfaceVariant.ContainerActive,
});
export const OutOfField = style({
  display: 'inline-flex',
  flexShrink: 0,
  padding: toRem(6),
  borderRadius: config.radii.R300,
  cursor: 'pointer',
  opacity: 0.7,
  selectors: {
    '&:hover': { opacity: 1 },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
});

export const Scroll = style({
  flex: '1 1 auto',
  minHeight: 0,
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  padding: `${toRem(4)} ${toRem(4)} ${toRem(8)}`,
  selectors: { [inSheet]: { padding: `0 ${toRem(8)}`, overflow: 'visible' } },
});
export const Heading = style({ padding: `${toRem(10)} ${toRem(8)} ${toRem(4)}` });
export const Row = style({
  display: 'flex',
  alignItems: 'center',
  gap: pad,
  width: '100%',
  minHeight: toRem(50),
  padding: `${toRem(5)} ${toRem(8)}`,
  borderRadius: toRem(8),
  textAlign: 'left',
  cursor: 'pointer',
  selectors: {
    '&:focus-visible': {
      backgroundColor: faint,
      outline: `2px solid ${color.Other.FocusRing}`,
      outlineOffset: toRem(-2),
    },
  },
  '@media': {
    // A tap leaves a hover behind it.
    '(hover: hover)': { selectors: { '&:hover': { backgroundColor: faint } } },
  },
});
/** One line and a sign instead of a picture. */
export const Short = style([
  Row,
  { minHeight: toRem(40), '@media': { [coarse]: { minHeight: toRem(48) } } },
]);
export const Words = style({
  flex: '1 1 0',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
});
export const Says = style({ flexShrink: 0 });
export const Tick = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: toRem(20),
  height: toRem(20),
  borderRadius: toRem(6),
  boxShadow: `inset 0 0 0 ${toRem(1.5)} color-mix(in srgb, currentColor 42%, transparent)`,
  selectors: {
    '[aria-checked=true] > &': {
      color: color.Primary.OnMain,
      backgroundColor: color.Primary.Main,
      boxShadow: 'none',
    },
  },
});
export const Picture = style({ borderRadius: '25%', flexShrink: 0 });
export const Sign = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: toRem(24),
  height: toRem(24),
  fontSize: toRem(20),
  lineHeight: 1,
});
export const SignImage = style({ width: '100%', height: '100%', objectFit: 'contain' });
export const Note = style({ padding: `${pad} ${toRem(8)}` });

const appear = keyframes({ from: { opacity: 0 }, to: { opacity: 1 } });
/** Where rows will be: seen only if they take longer than a moment. */
export const Ghost = style({
  display: 'flex',
  alignItems: 'center',
  gap: pad,
  height: toRem(50),
  padding: `0 ${toRem(8)}`,
  opacity: 0,
  animation: `${appear} 160ms ease-out 240ms forwards`,
});
export const GhostPicture = style({
  flexShrink: 0,
  width: toRem(36),
  height: toRem(36),
  borderRadius: '25%',
  backgroundColor: hairline,
});
export const GhostWords = style({
  height: pad,
  borderRadius: toRem(4),
  backgroundColor: hairline,
});

export const Foot = style({
  flexShrink: 0,
  display: 'flex',
  justifyContent: 'flex-end',
  padding: pad,
  borderTop: `1px solid ${hairline}`,
  backgroundColor: color.Surface.Container,
  selectors: {
    // Above the sheet's own space at its end.
    [inSheet]: {
      position: 'sticky',
      bottom: `calc(-1 * ${config.space.S200})`,
      marginTop: 'auto',
      padding: `${pad} ${toRem(16)}`,
    },
  },
});
/** Right below a field, with nothing between. */
export const DateFoot = style({
  display: 'flex',
  justifyContent: 'flex-end',
  gap: toRem(8),
  padding: `${toRem(8)} ${pad} ${pad}`,
  selectors: { [inSheet]: { padding: `${toRem(8)} ${toRem(16)}` } },
});
globalStyle(`[data-vaul-drawer] ${DateFoot} > button, [data-vaul-drawer] ${Foot} > button`, {
  flexGrow: 1,
});

/** The end of a menu's row that opens a box. */
export const Opens = style({ display: 'inline-flex', alignItems: 'center', gap: toRem(4) });

// The filters themselves, in the window beside a room and on the search's page.
// With large letters on a phone the order goes below them.
export const ChipsBar = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'flex-start',
  gap: toRem(8),
});
export const Chips = style({
  flex: `1 1 ${toRem(160)}`,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: toRem(8),
  minWidth: 0,
});
export const Chosen = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  minWidth: 0,
  maxWidth: toRem(240),
  height: toRem(24),
  padding: `0 ${toRem(8)} 0 ${toRem(4)}`,
  borderRadius: config.radii.Pill,
  backgroundColor: color.Success.Container,
  color: color.Success.OnContainer,
  cursor: 'pointer',
  selectors: {
    '&:hover': { backgroundColor: color.Success.ContainerHover },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
    '&[data-plain=true]': { paddingLeft: toRem(10) },
  },
});
// High enough for a finger; a sheet would make those with an icon higher still.
globalStyle(`${ChipsBar} > button, ${Chips}${Chips} > button`, {
  minHeight: toRem(24),
  '@media': { [coarse]: { height: toRem(32), minHeight: toRem(32) } },
});

export const OrderMenu = style({ width: toRem(248) });
export const OrderHead = style({
  padding: `${toRem(8)} ${pad}`,
  borderBottom: `1px solid ${hairline}`,
});
export const OrderChoices = style({
  display: 'flex',
  flexDirection: 'column',
  padding: toRem(4),
});
export const OrderNote = style({ padding: `${toRem(4)} ${toRem(8)} ${toRem(8)}` });
