import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const line = 'color-mix(in srgb, currentColor 10%, transparent)';
const tint = 'color-mix(in srgb, currentColor 6%, transparent)';
/** What a line, a heading and a row keep around them. */
const pad = toRem(12);
const focusRing = `2px solid ${color.Other.FocusRing}`;

const Frame = style({
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  outline: 'none',
  paddingBottom: 'var(--column-inset-bottom, 0px)',
});
/** In the place of a search's results. */
export const Column = style([Frame, { position: 'relative', flexShrink: 0, height: '100%' }]);
/** Over the whole room, its header included. */
export const Page = style([
  Frame,
  {
    position: 'absolute',
    inset: 0,
    zIndex: 2,
    backgroundColor: color.Background.Container,
    color: color.Background.OnContainer,
  },
]);
/** Left for one of its messages, it waits for the way back as it was. */
export const Away = style({ position: 'absolute', visibility: 'hidden' });

// The frame of a running call lies over every page of its room.
globalStyle(`body:has(${Page}:not(${Away})) [data-call-embed-container]`, {
  visibility: 'hidden',
});

/** Takes no place of its own. */
export const Shown = style({ display: 'contents' });
/** Under the mentions or pins: no width, and as high as it was. */
export const Under = style({
  flexShrink: 0,
  display: 'flex',
  justifyContent: 'flex-end',
  width: 0,
  minWidth: 0,
  overflow: 'hidden',
  visibility: 'hidden',
});
/** As wide as the room, by which what it holds has its width. */
export const UnderRoom = style({ flexShrink: 0, display: 'flex', justifyContent: 'flex-end' });

export const Head = style({
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  height: toRem(56),
  padding: `0 ${pad}`,
  borderBottom: `1px solid ${line}`,
  // The arrow's own padding stands before it.
  selectors: { [`${Page} > &`]: { paddingLeft: toRem(4) } },
});
export const HeadEnd = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  marginLeft: 'auto',
  marginRight: toRem(-6),
});
/** What came while the list was read, told in the heading. */
export const Came = style({
  position: 'relative',
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(4),
  height: toRem(24),
  padding: `0 ${toRem(10)} 0 ${toRem(7)}`,
  borderRadius: toRem(12),
  cursor: 'pointer',
  backgroundColor: color.Primary.Main,
  color: color.Primary.OnMain,
  ':focus-visible': { outline: focusRing, outlineOffset: toRem(2) },
  '@media': {
    '(hover: hover)': { ':hover': { backgroundColor: color.Primary.MainHover } },
    '(pointer: coarse)': {
      '::after': { content: '', position: 'absolute', inset: `${toRem(-10)} 0` },
    },
  },
});

export const Body = style({ position: 'relative', flexGrow: 1, minHeight: 0 });
// The place in the list is kept by hand (`useSteadyScroll`), alike in every
// browser.
export const Scroller = style({ overflowAnchor: 'none' });
export const Inside = style({
  padding: `${pad} ${config.space.S100} ${toRem(28)} ${pad}`,
});

export const Option = style({
  display: 'flex',
  alignItems: 'center',
  gap: pad,
  minHeight: toRem(24),
  paddingBottom: pad,
  cursor: 'pointer',
});
export const OptionWords = style({ flexGrow: 1 });

// One block parted by gaps, as the results of a search.
export const Rows = style({ display: 'flex', flexDirection: 'column', gap: toRem(4) });
export const Row = style({
  position: 'relative',
  minWidth: 0,
  padding: pad,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  ':focus-visible': { outline: focusRing, outlineOffset: toRem(-2) },
  selectors: {
    '&:first-child': {
      borderTopLeftRadius: config.radii.R400,
      borderTopRightRadius: config.radii.R400,
    },
    '&:last-child': {
      borderBottomLeftRadius: config.radii.R400,
      borderBottomRightRadius: config.radii.R400,
    },
    '&[data-beside-row]': { cursor: 'pointer' },
    // The one the room is open at.
    '&[aria-current=true]': {
      backgroundImage: `linear-gradient(${tint}, ${tint})`,
      boxShadow: `inset ${toRem(3)} 0 ${color.Primary.Main}`,
    },
  },
  '@media': {
    '(hover: hover)': {
      selectors: {
        '&[data-beside-row]:hover': { backgroundImage: `linear-gradient(${tint}, ${tint})` },
      },
    },
  },
});
// Long words and wide code break or scroll within the row.
globalStyle(`${Row} > div > div:last-child`, { minWidth: 0 });
export const RowHead = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: config.space.S200,
  minHeight: toRem(24),
});
export const RowWho = style({
  flexGrow: 1,
  minWidth: 0,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  columnGap: config.space.S200,
});
export const Unread = style({
  alignSelf: 'center',
  flexShrink: 0,
  width: toRem(8),
  height: toRem(8),
  borderRadius: '50%',
  backgroundColor: color.Critical.Main,
});
export const RowEnd = style({
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
});
export const RowButton = style({
  position: 'relative',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: toRem(24),
  minWidth: toRem(24),
  borderRadius: toRem(12),
  cursor: 'pointer',
  color: 'inherit',
  backgroundColor: tint,
  ':focus-visible': { outline: focusRing, outlineOffset: toRem(1) },
  selectors: {
    '&[data-open]': { width: toRem(40) },
  },
  '@media': {
    '(hover: hover)': { ':hover': { backgroundColor: line } },
    // As easy to hit with a finger as it is small to look at.
    '(pointer: coarse)': {
      '::after': {
        content: '',
        position: 'absolute',
        inset: `${toRem(-10)} ${toRem(-2)}`,
      },
    },
  },
});

/** Where a message will stand, before it is known. */
export const Blank = style({ borderRadius: toRem(5), backgroundColor: line });
export const BlankPicture = style({
  width: toRem(36),
  height: toRem(36),
  borderRadius: toRem(9),
  backgroundColor: line,
});
export const BlankWords = style({
  display: 'grid',
  gap: toRem(9),
  padding: `${toRem(5)} 0 ${toRem(4)}`,
});

/** What is said below or above the rows, with what to do about it. */
export const Note = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: `${toRem(8)} ${pad}`,
  minHeight: toRem(32),
  padding: `${pad} 0`,
});
export const NoteAbove = style({ paddingTop: 0 });
export const NoteWords = style({ flex: `1 1 ${toRem(110)}`, minWidth: 0 });
globalStyle(`${Note} + ${Note}`, { borderTop: `1px solid ${line}` });
export const None = style({ padding: `${toRem(20)} 0 ${pad}` });
