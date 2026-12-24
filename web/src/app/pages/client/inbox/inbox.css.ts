import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import * as page from '../../../features/explore-rooms/explore.css';
import { noticeWords } from '../../../features/preferences/rows.css';
import { BUTTON, GROUP_HEADING, LINE_DISTANCE } from '../../../styles/listMeasure';

/*
 * Notifications and Invites: flat rows on the page itself, laid out by its own
 * width, not by the kind of device.
 */
const compact = `(max-width: ${559 / 16}rem)`;
/** So narrow only for its letters: a phone with much larger ones than usual. */
const squeezed = '(max-width: 17rem)';
const coarse = '(pointer: coarse)';
const hairline = 'color-mix(in srgb, currentColor 10%, transparent)';
const faint = 'color-mix(in srgb, currentColor 6%, transparent)';
const focusRing = `2px solid ${color.Other.FocusRing}`;
const line = `1px solid ${hairline}`;

const GAP = toRem(LINE_DISTANCE);
const BUTTON_HEIGHT = toRem(BUTTON);
/** Between two buttons. */
const BETWEEN = toRem(10);

export const HeaderEnd = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: config.space.S200,
  flexShrink: 0,
  minWidth: 0,
  maxWidth: '50%',
});
export const HeaderButton = style({
  position: 'relative',
  flexShrink: 0,
  '@media': { [coarse]: { '::before': { content: '', position: 'absolute', inset: toRem(-2) } } },
});

/** What stands in it keeps its own distance from the top line. */
export const Column = style([page.Column, { paddingTop: 0 }]);

/** While any of this is in sight, the page counts as at its top. */
export const Top = style({ height: 0 });
export const TopReach = style({ width: 1, height: toRem(200), pointerEvents: 'none' });

// Its button goes below the words where there is no room beside them.
export const Notice = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: GAP,
  margin: `${GAP} 0`,
  padding: `${toRem(10)} ${toRem(14)}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  selectors: {
    '&[data-problem=true]': {
      backgroundColor: color.Critical.Container,
      color: color.Critical.OnContainer,
    },
  },
});
export const NoticeWords = style({
  flex: noticeWords,
  minWidth: 0,
  overflowWrap: 'anywhere',
});

export const Nothing = style({
  display: 'flex',
  alignItems: 'center',
  minHeight: toRem(GROUP_HEADING),
  marginTop: GAP,
});

// Above the messages: which of them are listed, and what is done to all that are.
// With large letters one stands over the other.
export const Tools = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: GAP,
  marginTop: toRem(20),
  // Before the first room as before every other.
  paddingBottom: GAP,
});
globalStyle(`${Tools} + * > ${Nothing}`, { marginTop: 0 });
export const Which = style([
  page.Kinds,
  {
    minHeight: BUTTON_HEIGHT,
    boxSizing: 'border-box',
    '@container': { [compact]: { flex: `1 1 ${toRem(120)}` } },
  },
]);
export const WhichOne = style([
  page.KindOne,
  {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    '@container': { [compact]: { flex: '1 1 auto' } },
  },
]);
globalStyle(`${Which} > ${WhichOne}`, { paddingTop: 0, paddingBottom: 0 });
globalStyle(`${WhichOne}::before`, {
  '@media': { [coarse]: { content: '', position: 'absolute', inset: `${toRem(-9)} 0` } },
});

// The messages of a room. The shared search results draw them: here without
// their cards, and all of a message opens it.
export const Messages = style({ display: 'flex', flexDirection: 'column' });
export const Room = style({
  paddingBottom: GAP,
  selectors: { '& + &': { borderTop: line } },
});
globalStyle(`${Room} [data-testid=search-result-group]`, { gap: 0 });
globalStyle(`${Room} header`, { height: toRem(GROUP_HEADING), padding: 0 });
const message = `${Room} [data-testid=search-result]`;
globalStyle(message, {
  position: 'relative',
  margin: `0 ${toRem(-10)}`,
  padding: `${toRem(10)} !important`,
  border: 'none',
  borderRadius: `${toRem(8)} !important`,
  backgroundColor: 'transparent !important',
  color: 'inherit',
  cursor: 'pointer',
});
globalStyle(`${message}:hover`, { backgroundColor: `${faint} !important` });
const open = 'button[data-event-id][title="Open"]';
globalStyle(`${message}:has(${open}:focus-visible)`, {
  outline: focusRing,
  outlineOffset: toRem(-2),
});
// The way to the message for the keyboard and a screen reader; for the
// pointer it is the whole message.
globalStyle(`${message} ${open}`, {
  position: 'absolute',
  width: 1,
  height: 1,
  minWidth: 0,
  minHeight: 0,
  padding: 0,
  border: 'none',
  overflow: 'hidden',
  opacity: 0,
  pointerEvents: 'none',
});

/** What is done to a room's messages, at the end of its heading. */
export const RoomEnd = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minWidth: 0,
  minHeight: BUTTON_HEIGHT,
});
export const RoomAct = style({
  position: 'relative',
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  flexShrink: 0,
  height: BUTTON_HEIGHT,
  // Its words end where the page's do.
  marginRight: toRem(-8),
  padding: `0 ${toRem(8)}`,
  borderRadius: config.radii.R300,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  opacity: 0.8,
  selectors: {
    '&:hover': { opacity: 1, backgroundColor: faint },
    '&:focus-visible': { opacity: 1, outline: focusRing },
  },
  '@media': {
    [coarse]: { '::before': { content: '', position: 'absolute', inset: `${toRem(-6)} 0` } },
  },
});
// With letters so large the name of the room needs the place; the button is
// called by its words all the same.
globalStyle(`${RoomAct} > span`, { '@container': { [squeezed]: { display: 'none' } } });

export const End = style({
  display: 'flex',
  justifyContent: 'center',
  minHeight: toRem(24),
});

// The invitations: groups of rows, each under its heading.
export const Group = style({ marginTop: GAP });
export const Heading = style({
  display: 'flex',
  alignItems: 'center',
  gap: BETWEEN,
  boxSizing: 'content-box',
  height: toRem(GROUP_HEADING),
  borderBottom: line,
});
export const HeadingWords = style({
  display: 'flex',
  alignItems: 'center',
  alignSelf: 'stretch',
  gap: config.space.S200,
  flex: '1 1 0',
  minWidth: 0,
  margin: 0,
  font: 'inherit',
  textAlign: 'left',
});
export const Fold = style([
  HeadingWords,
  {
    cursor: 'pointer',
    borderRadius: config.radii.R300,
    selectors: { '&:focus-visible': { outline: focusRing, outlineOffset: toRem(-2) } },
  },
]);
export const Arrow = style({
  flexShrink: 0,
  opacity: 0.65,
  selectors: { [`${Fold}:hover &`]: { opacity: 1 } },
});
// The icon's drawing begins a little within its box.
globalStyle(`${Fold} > ${Arrow}`, { marginLeft: toRem(-4) });
export const HeadingActs = style({
  display: 'flex',
  alignItems: 'center',
  gap: BETWEEN,
  flexShrink: 0,
});
/** What is done to all of a group, beside its heading where there is room. */
export const Beside = style([HeadingActs, { '@container': { [compact]: { display: 'none' } } }]);
/** The same in a line of its own, where there is not. */
export const Under = style({
  display: 'none',
  gap: BETWEEN,
  padding: `${GAP} 0`,
  borderBottom: line,
  '@container': { [compact]: { display: 'flex' } },
});
globalStyle(`${Under} > button`, { flex: '1 1 0', minWidth: 0 });
export const GroupProblem = style([page.Problem, { padding: `${GAP} 0`, borderBottom: line }]);

globalStyle('[data-item]:focus-visible', { outline: focusRing, outlineOffset: toRem(-2) });

export const List = style({ listStyle: 'none', margin: 0, padding: 0 });
export const Row = style({
  display: 'flex',
  alignItems: 'center',
  gap: GAP,
  padding: `${GAP} 0`,
  borderBottom: line,
  '@container': { [compact]: { flexWrap: 'wrap', alignItems: 'flex-start' } },
});
export const RowText = style([page.RowText, { overflowWrap: 'anywhere' }]);
export const RowName = style([page.RowName, { fontWeight: config.fontWeight.W700 }]);
export const RowTitle = style([
  page.RowTitle,
  { '@container': { [compact]: { flexWrap: 'wrap', columnGap: config.space.S200, rowGap: 2 } } },
]);
export const Quiet = style({ opacity: config.opacity.P300 });
export const Quote = style({
  margin: `${toRem(3)} 0`,
  paddingLeft: toRem(10),
  borderLeft: `${toRem(3)} solid color-mix(in srgb, currentColor 24%, transparent)`,
});
export const RowActs = style([HeadingActs, { '@container': { [compact]: { flexBasis: '100%' } } }]);
globalStyle(`${RowActs} > button`, { '@container': { [compact]: { flex: '1 1 0' } } });

const Shape = style({ backgroundColor: color.SurfaceVariant.Container, flexShrink: 0 });
export const WaitingFace = style([Shape, { borderRadius: '25%' }]);
export const WaitingLine = style([Shape, { borderRadius: toRem(4) }]);
