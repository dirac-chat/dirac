import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { faint, hairline } from '../preferences/tints';
import { Fits } from '../../components/FullScreenView.css';
import { LINE_DISTANCE } from '../../styles/listMeasure';

/*
 * The box that makes a room or a space: a head, a foot, and between them what
 * is asked, which alone scrolls. On a phone it is the whole page.
 */

const coarse = '(pointer: coarse)';
const ring = `${config.borderWidth.B500} solid ${color.Other.FocusRing}`;
const side = toRem(20);

export const Frame = style({
  width: toRem(540),
  maxWidth: `calc(100vw - ${toRem(32)})`,
  // The buttons stay in view however low the window is.
  maxHeight: `min(${toRem(852)}, calc(100% - ${toRem(48)}))`,
  display: 'flex',
  borderRadius: config.radii.R400,
  overflow: 'hidden',
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  boxShadow: `inset 0 0 0 1px ${hairline}, ${config.shadow.E400}`,
});

export const Box = style({
  flex: '1 1 0',
  minWidth: 0,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
});

export const Head = style({
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  minHeight: toRem(66),
  padding: `${toRem(8)} ${toRem(10)} ${toRem(8)} ${side}`,
  borderBottom: `1px solid ${hairline}`,
});
export const HeadWords = style({ flex: '1 1 0', minWidth: 0 });
export const Title = style({ fontSize: toRem(18), fontWeight: config.fontWeight.W600 });

export const Middle = style({ flex: '1 1 0', minHeight: 0, overflowY: 'auto' });
globalStyle(`${Frame} ${Middle}`, { flexBasis: 'auto' });
// The same in a page that a wide window made a box.
Object.values(Fits).forEach((fits) =>
  globalStyle(`${fits} ${Box}, ${fits} ${Middle}`, { flexBasis: 'auto' })
);

// The browser draws a field set with a border and lets it grow past its place.
export const Fields = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(18),
  minWidth: 0,
  margin: 0,
  border: 'none',
  padding: `${toRem(18)} ${side}`,
  selectors: { '&:disabled': { opacity: 0.6 } },
});

export const Kind = style({ display: 'flex', alignItems: 'center', gap: toRem(12) });

export const Label = style({
  display: 'block',
  marginBottom: toRem(6),
  lineHeight: toRem(16),
  fontWeight: config.fontWeight.W600,
});
export const Optional = style({ fontWeight: config.fontWeight.W400, opacity: 0.6 });

export const Named = style({ display: 'flex', gap: toRem(14) });
export const NameField = style({ flex: '1 1 0', minWidth: 0 });

export const PictureSpot = style({ position: 'relative', flexShrink: 0, height: toRem(70) });
export const Picture = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: toRem(3),
  width: toRem(70),
  height: toRem(70),
  borderRadius: '25%',
  overflow: 'hidden',
  cursor: 'pointer',
  border: '1px dashed color-mix(in srgb, currentColor 40%, transparent)',
  selectors: {
    '&[data-chosen=true]': { border: 'none' },
    '&:hover:not(:disabled)': { backgroundColor: faint },
    '&:focus-visible': { outline: ring, outlineOffset: toRem(2) },
  },
});
export const PictureImage = style({ width: '100%', height: '100%', objectFit: 'cover' });
export const PictureRemove = style({
  position: 'absolute',
  top: toRem(-8),
  right: toRem(-8),
  display: 'flex',
  padding: toRem(4),
  borderRadius: '50%',
  cursor: 'pointer',
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  boxShadow: `0 0 0 2px ${color.Surface.Container}`,
  selectors: { '&:focus-visible': { outline: ring } },
  '@media': {
    [coarse]: {
      '::before': { content: '', position: 'absolute', inset: toRem(-10) },
    },
  },
});

export const Field = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  height: toRem(48),
  padding: `0 ${toRem(16)}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  cursor: 'text',
  selectors: {
    '&:focus-within': { outline: ring, outlineOffset: toRem(-2) },
    '&[data-wrong=true]': {
      backgroundColor: color.Critical.Container,
      color: color.Critical.OnContainer,
    },
  },
});
export const FieldLow = style({
  gap: toRem(8),
  height: toRem(40),
  padding: `0 ${toRem(12)}`,
  '@media': { [coarse]: { height: toRem(44) } },
});
export const Input = style({
  flex: '1 1 0',
  minWidth: 0,
  height: '100%',
  padding: 0,
  background: 'none',
  border: 'none',
  outline: 'none',
  color: 'inherit',
  font: 'inherit',
  fontSize: toRem(15),
  '::placeholder': { color: 'inherit', opacity: 0.55 },
  // A phone's browser zooms into a field with smaller letters.
  '@media': { [coarse]: { fontSize: toRem(16) } },
});
// The field takes the whole box, also under what stands before it there.
const from = (px: number) => ({ marginLeft: toRem(-px), paddingLeft: toRem(px) });
globalStyle(`${Field} > ${Input}`, from(46));
globalStyle(`${FieldLow} > ${Input}`, from(36));
globalStyle(`${Field} > svg`, { flexShrink: 0, pointerEvents: 'none' });
export const Server = style({ maxWidth: '50%', opacity: 0.75 });
export const Topic = style({
  display: 'block',
  width: '100%',
  height: toRem(60),
  minHeight: toRem(60),
  maxHeight: toRem(240),
  padding: `${toRem(9)} ${toRem(12)}`,
  resize: 'vertical',
  border: 'none',
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  font: 'inherit',
  fontSize: toRem(15),
  lineHeight: 1.4,
  selectors: { '&:focus-visible': { outline: ring, outlineOffset: toRem(-2) } },
  '@media': { [coarse]: { fontSize: toRem(16) } },
});

// Who can join: one box, with what belongs to "Public" inside it.
export const Choices = style({
  borderRadius: toRem(10),
  overflow: 'hidden',
  boxShadow: `inset 0 0 0 1px ${hairline}`,
});
export const Choice = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  width: '100%',
  minHeight: toRem(46),
  padding: `${toRem(8)} ${toRem(14)}`,
  textAlign: 'left',
  cursor: 'pointer',
  selectors: {
    '& + &': { borderTop: `1px solid ${hairline}` },
    '&:hover:not(:disabled)': { backgroundColor: faint },
    '&:focus-visible': { outline: ring, outlineOffset: toRem(-2), borderRadius: toRem(10) },
  },
});
export const ChoiceName = style({ flex: '1 1 0', fontWeight: config.fontWeight.W500 });
export const Radio = style({
  flexShrink: 0,
  width: toRem(18),
  height: toRem(18),
  borderRadius: '50%',
  border: '1.5px solid color-mix(in srgb, currentColor 60%, transparent)',
  selectors: {
    '&[data-on=true]': {
      border: `${toRem(6)} solid ${color.Primary.Main}`,
      backgroundColor: color.Surface.Container,
    },
  },
});
export const Within = style({
  padding: `${toRem(10)} ${toRem(14)} ${toRem(4)}`,
  borderTop: `1px solid ${hairline}`,
  backgroundColor: faint,
});
export const WithinField = style({ backgroundColor: color.Surface.Container });

export const Problem = style({ marginTop: toRem(6), color: color.Critical.Main });

export const More = style({ borderTop: `1px solid ${hairline}`, paddingTop: toRem(6) });
export const MoreButton = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(8),
  width: '100%',
  minHeight: toRem(40),
  cursor: 'pointer',
  borderRadius: toRem(6),
  selectors: { '&:focus-visible': { outline: ring } },
  '@media': { [coarse]: { minHeight: toRem(44) } },
});
export const Chevron = style({
  selectors: { '&[data-open=true]': { transform: 'rotate(90deg)' } },
});

// The founders: those chosen, the field, and whom it can mean under it.
export const Founders = style({
  padding: `${toRem(10)} 0`,
  borderBottom: `1px solid ${hairline}`,
});
export const Chosen = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: toRem(8),
  marginTop: toRem(8),
});
export const Person = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(8),
  maxWidth: '100%',
  minHeight: toRem(34),
  padding: `0 ${toRem(4)} 0 ${toRem(6)}`,
  borderRadius: toRem(9),
  backgroundColor: color.SurfaceVariant.Container,
});
export const FounderField = style({ height: toRem(32), marginTop: toRem(8) });
globalStyle(`${FounderField} > ${Input}`, from(12));
export const People = style({ marginTop: toRem(4) });
export const Suggestion = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(8),
  width: '100%',
  minHeight: toRem(38),
  padding: `0 ${toRem(8)}`,
  borderRadius: toRem(8),
  cursor: 'pointer',
  selectors: {
    '&:hover, &[aria-selected=true]': { backgroundColor: faint },
  },
  '@media': { [coarse]: { minHeight: toRem(44) } },
});
export const Address = style({ minWidth: 0, opacity: 0.75 });

export const Foot = style({
  flexShrink: 0,
  borderTop: `1px solid ${hairline}`,
  padding: `${toRem(12)} ${side}`,
});
export const Acts = style({ display: 'flex', justifyContent: 'flex-end', gap: toRem(10) });
export const FootProblem = style({
  marginBottom: toRem(10),
  color: color.Critical.Main,
  overflowWrap: 'anywhere',
});

// What is still to be done for a room that is there.
export const Left = style({ display: 'flex', flexDirection: 'column', gap: toRem(8) });
export const LeftInRoom = style({ padding: config.space.S400 });
export const LeftInPage = style({ marginTop: toRem(LINE_DISTANCE) });
export const LeftInFoot = style({ marginBottom: toRem(12) });
export const LeftLine = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  padding: `${toRem(10)} ${toRem(14)}`,
  borderRadius: toRem(10),
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
export const LeftWords = style({ flex: '1 1 0', minWidth: 0, overflowWrap: 'anywhere' });
