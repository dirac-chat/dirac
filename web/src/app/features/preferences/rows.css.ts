import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { faint, hairline, step } from './tints';
import { narrow, pageWidth, wide } from './width.css';

/*
 * The settings pages: flat rows on the page itself, parted by hairlines, with
 * no cards. A section's name stands above its rows, or beside them once the
 * page is wide enough.
 */

export const Fill = style({ containerType: 'inline-size', containerName: pageWidth });

// A field is as narrow as its place, not as the letters it would like to show.
globalStyle(`${Fill} input`, { minWidth: 0 });

// The scroll area keeps a strip free at its right for the scrollbar, about as
// wide as the padding: only the left has one of its own.
export const Body = style({
  padding: `0 0 ${toRem(72)} ${config.space.S400}`,
  '@container': {
    [wide]: { padding: `0 ${toRem(24)} ${toRem(96)} ${toRem(40)}`, maxWidth: toRem(1040) },
  },
});

export const Top = style({
  padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
  '@container': { [wide]: { paddingLeft: toRem(40) } },
});

export const Section = style({
  padding: `${config.space.S600} 0 ${config.space.S400}`,
  selectors: { '& + &': { borderTop: `1px solid ${hairline}` } },
  '@container': {
    [wide]: {
      display: 'grid',
      gridTemplateColumns: `${toRem(212)} minmax(0, 1fr)`,
      columnGap: toRem(44),
      padding: `${toRem(28)} 0`,
    },
  },
});

export const SectionHead = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  columnGap: config.space.S300,
  rowGap: config.space.S100,
  paddingBottom: config.space.S200,
  '@container': {
    [wide]: {
      flexDirection: 'column',
      flexWrap: 'nowrap',
      alignItems: 'flex-start',
      padding: `${toRem(12)} 0 0`,
    },
  },
});

export const SectionNote = style({
  flexBasis: '100%',
  '@container': { [wide]: { flexBasis: 'auto' } },
});

export const SectionRows = style({ minWidth: 0 });

export const Mark = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(5),
  opacity: config.opacity.P300,
  whiteSpace: 'nowrap',
});

const flash = keyframes({
  '0%, 60%': { backgroundColor: 'color-mix(in srgb, var(--dirac-accent) 20%, transparent)' },
  '100%': { backgroundColor: 'transparent' },
});

export const Row = style({
  position: 'relative',
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  columnGap: config.space.S300,
  rowGap: config.space.S200,
  minHeight: toRem(48),
  padding: `${toRem(10)} 0`,
  selectors: {
    '& + &': { borderTop: `1px solid ${hairline}` },
    '&[data-found=true]::before': {
      content: '',
      position: 'absolute',
      inset: `0 ${toRem(-10)}`,
      borderRadius: config.radii.R400,
      animation: `${flash} 2.4s ease-out both`,
      pointerEvents: 'none',
    },
  },
});

// A setting that takes the page's whole width instead of a row.
export const Spot = style([Row, { display: 'block', padding: 0 }]);

export const RowText = style({
  flex: '1 1 0',
  minWidth: `min(${toRem(150)}, 60%)`,
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(1),
  // A switch is small enough to stay at the end of the line of any row.
  selectors: { 'label > &': { minWidth: `min(${toRem(150)}, 44%)` } },
});

export const RowControl = style({
  flexShrink: 0,
  maxWidth: '100%',
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
});

// A control too wide to share a phone's line stands below its name.
export const RowControlBelow = style({
  '@container': { [narrow]: { flexBasis: '100%' } },
});

export const RowUnder = style({ flexBasis: '100%', minWidth: 0 });

export const Title = style({ fontWeight: config.fontWeight.W500, overflowWrap: 'anywhere' });

export const Tight = style({ overflowWrap: 'anywhere' });

globalStyle(`label.${Row}`, { cursor: 'pointer' });

export const LinkRow = style([
  Row,
  {
    width: '100%',
    textAlign: 'left',
    cursor: 'pointer',
    selectors: {
      '&:hover::after': {
        content: '',
        position: 'absolute',
        inset: `0 ${toRem(-10)}`,
        borderRadius: config.radii.R400,
        backgroundColor: faint,
        pointerEvents: 'none',
      },
      '&:focus-visible': {
        outline: `2px solid ${color.Other.FocusRing}`,
        outlineOffset: toRem(2),
        borderRadius: config.radii.R300,
      },
    },
  },
]);

export const Words = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S200 });

export const WordList = style([Words, { paddingBottom: toRem(10) }]);

export const Word = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  minHeight: toRem(30),
  maxWidth: '100%',
  padding: `0 ${toRem(4)} 0 ${toRem(10)}`,
  borderRadius: toRem(7),
  backgroundColor: color.SurfaceVariant.Container,
  overflowWrap: 'anywhere',
});

export const WordRemove = style({
  display: 'inline-flex',
  padding: toRem(3),
  borderRadius: toRem(5),
  cursor: 'pointer',
  opacity: 0.6,
  selectors: {
    '&:hover': { opacity: 1, backgroundColor: step },
    '&:focus-visible': { opacity: 1, outline: `2px solid ${color.Other.FocusRing}` },
  },
  '@media': { '(pointer: coarse)': { padding: toRem(8) } },
});

export const State = style({
  width: toRem(28),
  height: toRem(28),
  borderRadius: '50%',
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  selectors: {
    '&[data-good=true]': { color: color.Success.Main, backgroundColor: color.Success.Container },
    '&[data-good=none]': { backgroundColor: color.SurfaceVariant.Container },
    '&[data-good=false]': { color: color.Warning.Main, backgroundColor: color.Warning.Container },
  },
});

/**
 * The least width of a notice's words with its button beside them: one goes
 * below them only with letters larger than usual.
 */
export const noticeWords = `1 1 min(${toRem(140)}, 70%)`;
export const NoticeText = style({ flex: noticeWords, minWidth: 0 });
// With several buttons, or a long one.
export const NoticeWords = style({ flex: `1 1 min(${toRem(220)}, 70%)`, minWidth: 0 });

export const Notice = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: toRem(12),
  margin: `${toRem(16)} 0 0`,
  padding: `${toRem(10)} ${toRem(14)}`,
  borderRadius: toRem(10),
  backgroundColor: color.SurfaceVariant.Container,
});

export const NoticeActs = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S200 });

// At the page's lower edge, over its rows: none of them moves for it.
export const NoticeBelow = style([
  Notice,
  {
    position: 'sticky',
    bottom: config.space.S300,
    zIndex: 1,
    color: color.SurfaceVariant.OnContainer,
    boxShadow: `inset 0 0 0 1px ${hairline}, ${config.shadow.E300}`,
  },
]);

// Over the app, below its headers: the box one writes in stays free.
export const News = style({
  position: 'fixed',
  top: `calc(var(--safe-area-top) + ${toRem(68)})`,
  insetInline: 0,
  maxWidth: toRem(480),
  marginInline: 'auto',
  padding: `0 ${config.space.S300}`,
  zIndex: config.zIndex.Max,
});

// At the page's lower edge while something of it is not saved.
export const SaveBar = style({
  position: 'sticky',
  bottom: config.space.S300,
  zIndex: 1,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: config.space.S200,
  padding: `${config.space.S200} ${config.space.S300}`,
  borderRadius: config.radii.R500,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  boxShadow: `inset 0 0 0 1px ${hairline}, ${config.shadow.E300}`,
});
export const SaveWords = style({
  flex: '1 1 0',
  minWidth: toRem(150),
  display: 'flex',
  flexDirection: 'column',
});
