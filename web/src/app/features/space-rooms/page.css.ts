import { createVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';
import { BUTTON, GROUP_HEADING, LINE, LINE_DISTANCE } from '../../styles/listMeasure';
import { pageWidth } from '../preferences/width.css';
import { faint, hairline } from '../preferences/tints';
import * as frame from '../preferences/frame.css';
import * as rows from '../preferences/rows.css';

export { Spoken } from '../../styles/Text.css';

/*
 * The page of a space: one flat column on the page itself, laid out by the
 * page's own width, not by the kind of device.
 */

/** A page as narrow as a phone's, also beside the room list of a small window. */
const compact = `${pageWidth} (max-width: ${559 / 16}rem)`;
const roomy = `${pageWidth} (min-width: ${560 / 16}rem)`;
/** So narrow only for its letters: a phone with much larger ones than usual. */
const squeezed = `${pageWidth} (max-width: 17rem)`;
const coarse = '(pointer: coarse)';

/** What only a page of one of the two widths shows. */
export const OnlyRoomy = style({
  display: 'contents',
  '@container': { [compact]: { display: 'none' } },
});
export const OnlyCompact = style({
  display: 'contents',
  '@container': { [roomy]: { display: 'none' } },
});

// Where a style of the settings pages is taken over with a value of its own,
// `&&` lets that value win in whatever order the stylesheets are loaded.
export const Body = style([
  rows.Body,
  {
    selectors: { '&&': { paddingTop: toRem(28) } },
    '@container': { [compact]: { selectors: { '&&': { paddingTop: config.space.S400 } } } },
  },
]);
export const TopPhone = style({
  padding: `0 ${config.space.S200} 0 ${config.space.S100}`,
  '@container': { [squeezed]: { paddingRight: config.space.S100 } },
});
// The buttons give the name of the page some of their width, never a finger's.
globalStyle(`${TopPhone} > *`, { '@container': { [squeezed]: { gap: config.space.S100 } } });
globalStyle(`${TopPhone} h1`, { '@container': { [squeezed]: { fontSize: toRem(15) } } });
globalStyle(`${TopPhone} button[aria-label]`, {
  '@container': { [squeezed]: { width: `max(44px, ${toRem(28)})`, flexShrink: 0 } },
});
// "Done" has words, and takes the place of whose page it is: that was there
// until "Arrange" was pressed.
globalStyle(`${TopPhone}:has([data-arrange-act]) [data-testid="page-account"]`, {
  '@container': { [squeezed]: { display: 'none' } },
});
export const PageName = style({ minWidth: 0, flex: '1 1 auto' });
export const PageIcon = style({ flexShrink: 0 });

// The space: its picture, name, topic and facts.
export const Head = style({
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr) auto',
  gridTemplateRows: 'auto auto auto 1fr',
  gridTemplateAreas:
    '"picture name invite" "picture topic invite" "picture facts invite" "picture . invite"',
  columnGap: toRem(20),
  marginBottom: toRem(14),
  '@container': {
    [compact]: {
      gridTemplateColumns: 'auto minmax(0, 1fr)',
      gridTemplateRows: 'auto auto auto',
      gridTemplateAreas: '"picture name" "picture facts" "topic topic"',
      columnGap: toRem(14),
      marginBottom: config.space.S400,
      selectors: { '&[data-arranging=true]': { display: 'none' } },
    },
  },
});
export const HeadPicture = style({
  gridArea: 'picture',
  position: 'relative',
  overflow: 'hidden',
  borderRadius: '25%',
  width: toRem(76),
  height: toRem(76),
  '@container': { [compact]: { width: toRem(56), height: toRem(56) } },
});
export const HeadName = style({
  gridArea: 'name',
  overflowWrap: 'anywhere',
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
  '@container': { [compact]: { alignSelf: 'end' } },
});
export const HeadTopic = style({
  gridArea: 'topic',
  marginTop: toRem(4),
  minWidth: 0,
  '@container': { [compact]: { marginTop: toRem(12) } },
});
export const HeadFacts = style({
  gridArea: 'facts',
  display: 'flex',
  flexWrap: 'wrap',
  columnGap: toRem(14),
  rowGap: toRem(2),
  marginTop: toRem(8),
  '@container': { [compact]: { alignSelf: 'start', marginTop: toRem(2) } },
});
export const Fact = style({
  position: 'relative',
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  opacity: 0.9,
  borderRadius: toRem(4),
  selectors: {
    'button&': { cursor: 'pointer' },
    'button&:hover': { opacity: 1, textDecoration: 'underline' },
    'button&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
  '@media': {
    [coarse]: {
      selectors: { 'button&::before': { content: '', position: 'absolute', inset: toRem(-13) } },
    },
  },
});
export const HeadInvite = style({
  gridArea: 'invite',
  '@container': { [compact]: { display: 'none' } },
});

// Above the rooms: the field, the filter, and the way to arranging.
export const Tools = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  '@container': { [compact]: { selectors: { '&[data-tools=false]': { display: 'none' } } } },
});
export const Find = style([
  frame.SearchField,
  {
    flex: '1 1 0',
    minWidth: 0,
    selectors: { '&&': { height: toRem(36), borderRadius: config.radii.R400 } },
    '@media': { [coarse]: { selectors: { '&&': { height: toRem(44) } } } },
  },
]);
export const FindInput = style([
  frame.SearchInput,
  {
    selectors: { '&&': { fontSize: toRem(15) } },
    '@media': { [coarse]: { selectors: { '&&': { fontSize: toRem(16) } } } },
  },
]);
const notice = (margin: string | number) =>
  style([rows.Notice, { selectors: { '&&': { margin } } }]);
export const Notice = notice(0);
export const NoticeAbove = notice(`${toRem(LINE_DISTANCE)} 0 0`);
export const NoticeInGroup = notice(`${toRem(LINE_DISTANCE)} 0`);

export const Groups = style({
  position: 'relative',
  paddingTop: toRem(10),
  '@container': { [compact]: { paddingTop: 0 } },
});

// A group: its heading over its rooms.
export const Group = style({
  position: 'relative',
  marginTop: toRem(LINE_DISTANCE),
});
export const GroupHead = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: toRem(10),
  height: toRem(GROUP_HEADING + LINE),
  paddingBottom: toRem(LINE),
  margin: 0,
  boxShadow: `inset 0 -1px ${hairline}`,
  selectors: { '&[data-dragged=true]': { zIndex: 2, opacity: 0.9 } },
  // The buttons go below the name, which has the first line to itself.
  '@container': {
    [squeezed]: { height: 'auto', minHeight: toRem(GROUP_HEADING + LINE), flexWrap: 'wrap' },
  },
});
export const GroupName = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minWidth: 0,
  textAlign: 'left',
  borderRadius: config.radii.R300,
  selectors: {
    'button&': { cursor: 'pointer', alignSelf: 'stretch' },
    'button&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
});
export const GroupHeading = style({
  alignSelf: 'stretch',
  minWidth: 0,
  display: 'flex',
  margin: 0,
  font: 'inherit',
  '@container': { [squeezed]: { flexBasis: '100%', minHeight: toRem(BUTTON) } },
});
export const GroupTitle = style({ minWidth: 0, display: 'flex' });
// Darker under the pointer, which is all that shows there; a finger leaves no
// pointer behind.
// It begins where the words of a heading without one begin.
export const Chevron = style({
  flexShrink: 0,
  opacity: 0.8,
  marginLeft: toRem(-3),
  selectors: { '&&': { width: toRem(16), height: toRem(16) } },
  '@media': {
    '(hover: hover)': { selectors: { [`button${GroupName}:hover &`]: { opacity: 1 } } },
  },
});
export const GroupTopic = style({ paddingTop: toRem(LINE_DISTANCE) });
export const GroupProblem = style({ display: 'flex', paddingTop: toRem(LINE_DISTANCE) });
export const Grow = style({ flex: '1 1 0' });

export const List = style({ position: 'relative', listStyle: 'none', margin: 0, padding: 0 });

// Rows reach a little beyond the column, so that their highlight does not
// touch the pictures. What is out of sight is neither laid out nor painted: a
// space can list thousands of rooms.
const beyond = toRem(10);
export const Row = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  margin: `0 -${beyond}`,
  padding: `${toRem(LINE_DISTANCE)} ${beyond} ${toRem(LINE_DISTANCE + LINE)}`,
  borderRadius: config.radii.R400,
  contentVisibility: 'auto',
  // The height of what is in it, without the padding.
  containIntrinsicSize: `auto ${toRem(41)}`,
  selectors: {
    '&::before': {
      content: '',
      position: 'absolute',
      left: beyond,
      right: beyond,
      bottom: 0,
      height: 1,
      backgroundColor: hairline,
      pointerEvents: 'none',
    },
    '&[data-opens=true]:hover': { backgroundColor: faint },
    '&[data-dragged=true]': {
      zIndex: 2,
      contentVisibility: 'visible',
      backgroundColor: color.SurfaceVariant.Container,
      boxShadow: config.shadow.E300,
    },
  },
});
export const RowText = style({
  flex: '1 1 0',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 1,
});
globalStyle(Row, { '@container': { [squeezed]: { columnGap: toRem(6) } } });
// Where the letters leave the name no room, "Join" and the arrows go below it.
const closed = `${Row}[data-opens=false]`;
globalStyle(closed, { '@container': { [squeezed]: { flexWrap: 'wrap' } } });
globalStyle(`${closed} > ${RowText}`, { '@container': { [squeezed]: { flexBasis: toRem(100) } } });
globalStyle(`${closed} > ${RowText} ~ :last-child`, {
  '@container': { [squeezed]: { marginLeft: 'auto' } },
});
export const RowTitle = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minWidth: 0,
  minHeight: toRem(22),
  // The name keeps the first line, before "Suggested".
  '@container': { [squeezed]: { flexWrap: 'wrap' } },
});
export const RowName = style({
  minWidth: 0,
  fontSize: toRem(15),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W500,
  textAlign: 'left',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  // Cut at its own end, whichever way it is written.
  unicodeBidi: 'plaintext',
  selectors: { '&[data-unread=true]': { fontWeight: config.fontWeight.W700 } },
});
// The whole row opens the room; what else stands in it lies above this.
export const RowOpen = style([
  RowName,
  {
    cursor: 'pointer',
    outline: 'none',
    selectors: {
      '&::after': { content: '', position: 'absolute', inset: 0, borderRadius: 'inherit' },
      '&:focus-visible::after': {
        outline: `2px solid ${color.Other.FocusRing}`,
        outlineOffset: toRem(-2),
        borderRadius: config.radii.R400,
      },
    },
  },
]);
export const Above = style({ position: 'relative', zIndex: 1 });

export const Tag = style({
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(4),
  padding: `${toRem(1)} ${toRem(6)}`,
  borderRadius: toRem(5),
  backgroundColor: color.SurfaceVariant.Container,
  whiteSpace: 'nowrap',
  selectors: {
    '&[data-live=true]': {
      backgroundColor: color.Success.Container,
      color: color.Success.OnContainer,
    },
  },
});

export const Count = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  opacity: config.opacity.P300,
  whiteSpace: 'nowrap',
  '@container': { [compact]: { display: 'none' } },
});
export const Unread = style({
  display: 'inline-flex',
  justifyContent: 'center',
  minWidth: toRem(16),
  color: diracColor.Unread,
});
// Numbers and buttons stand under each other from row to row.
export const Action = style({
  position: 'relative',
  zIndex: 1,
  display: 'flex',
  justifyContent: 'flex-end',
  alignItems: 'center',
  flexShrink: 0,
  minWidth: toRem(71),
  '@container': {
    [compact]: { minWidth: 0, selectors: { '&[data-empty=true]': { display: 'none' } } },
  },
});
export const ClosedWords = style({ opacity: config.opacity.P300, whiteSpace: 'nowrap' });

// Small buttons with an area around them that is large enough for a finger.
export const Small = style({
  position: 'relative',
  zIndex: 1,
  '::before': { content: '', position: 'absolute', inset: `${toRem(-9)} ${toRem(-9)}` },
});
export const MenuButton = style([Small, { flexShrink: 0, marginLeft: toRem(-6) }]);
export const Arrows = style({ display: 'flex', gap: toRem(10), flexShrink: 0 });
export const ArrowUp = style([
  Small,
  { '::before': { inset: `${toRem(-9)} ${toRem(-5)} ${toRem(-9)} ${toRem(-13)}` } },
]);
export const ArrowDown = style([
  Small,
  { '::before': { inset: `${toRem(-9)} ${toRem(-13)} ${toRem(-9)} ${toRem(-5)}` } },
]);
globalStyle(`${Arrows} [aria-disabled="true"]`, { opacity: 0.35, cursor: 'default' });
// The arrows and the grip take more than "Join": what stands beside the name
// goes below it already with letters a little larger.
const tight = `${pageWidth} (max-width: 22rem)`;
globalStyle(`${Row}:has(${Arrows}) ${RowTitle}`, {
  '@container': { [tight]: { flexWrap: 'wrap' } },
});
globalStyle(`${GroupHead}:has(${Arrows})`, {
  '@container': {
    [tight]: {
      height: 'auto',
      minHeight: toRem(GROUP_HEADING + LINE),
      padding: `${toRem(6)} 0 ${toRem(6 + LINE)}`,
      flexWrap: 'wrap',
    },
  },
});
globalStyle(`${GroupHead} > ${Arrows}`, { marginLeft: 'auto' });
// On the line of the grip, however long the name is.
globalStyle(`${GroupHead}:has(${Arrows}) > ${GroupHeading}`, {
  '@container': {
    [tight]: {
      flex: '0 1 auto',
      maxWidth: `calc(100% - ${toRem(28)})`,
      minHeight: toRem(BUTTON),
    },
  },
});

export const Grip = style({
  position: 'relative',
  flexShrink: 0,
  display: 'inline-flex',
  width: toRem(18),
  opacity: config.opacity.P300,
  cursor: 'grab',
  touchAction: 'none',
  userSelect: 'none',
  selectors: {
    '&:hover': { opacity: 1 },
    '&:active': { cursor: 'grabbing' },
    '&::before': {
      content: '',
      position: 'absolute',
      inset: `${toRem(-20)} ${toRem(-14)} ${toRem(-20)} ${toRem(-12)}`,
    },
  },
});
// Where what is dragged would go.
export const DropLine = style({
  position: 'absolute',
  left: 0,
  right: 0,
  height: 2,
  borderRadius: 1,
  backgroundColor: color.Primary.Main,
  pointerEvents: 'none',
  zIndex: 3,
});

const fade = createVar();
export const Waiting = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  // As high as a room with one line of topic.
  height: toRem(66),
  borderBottom: `1px solid ${hairline}`,
  vars: { [fade]: '1' },
  selectors: {
    '&:nth-last-child(2):not(:only-child)': { vars: { [fade]: '0.7' } },
    '&:last-child:not(:only-child)': { vars: { [fade]: '0.45' } },
  },
});
export const WaitingFace = style({
  width: toRem(40),
  height: toRem(40),
  borderRadius: '25%',
  backgroundColor: color.SurfaceVariant.Container,
  opacity: fade,
});
export const WaitingLines = style({ flex: '1 1 0', display: 'grid', gap: toRem(8) });
export const WaitingLine = style({
  borderRadius: toRem(4),
  backgroundColor: color.SurfaceVariant.Container,
  opacity: fade,
});

export const Empty = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  gap: toRem(4),
  padding: `${toRem(20)} 0`,
});
export const EmptyActs = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S200,
  paddingTop: toRem(10),
});

/**
 * Buttons with words are 32 px high, as everywhere: on touch what surrounds
 * them belongs to them too.
 */
export const Reach = style({});
// The name of a group is as high as its heading by itself.
globalStyle(`${Reach} button:not(${Small}):not(${GroupName})`, {
  '@media': { [coarse]: { position: 'relative' } },
});
globalStyle(`${Reach} button:not(${Small}):not(${GroupName})::before`, {
  '@media': { [coarse]: { content: '', position: 'absolute', inset: `${toRem(-6)} ${toRem(-3)}` } },
});
