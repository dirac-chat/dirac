import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { BUTTON, GROUP_HEADING, LINE, LINE_DISTANCE } from '../../styles/listMeasure';
import { noticeWords } from '../preferences/rows.css';

export { Spoken } from '../../styles/Text.css';

/*
 * The page is laid out by its own width, not by the kind of device: beside
 * the room list of a small window it is as narrow as a phone's.
 */
const page = 'explore-rooms';
const compact = `${page} (max-width: ${559 / 16}rem)`;
const roomy = `${page} (min-width: ${800 / 16}rem)`;
/** So narrow only for its letters: a phone with much larger ones than usual. */
const squeezed = `${page} (max-width: 17rem)`;
const coarse = '(pointer: coarse)';

// Lines and fills made of the text's own color fit every theme.
const hairline = 'color-mix(in srgb, currentColor 10%, transparent)';
const faint = 'color-mix(in srgb, currentColor 6%, transparent)';
const chosen = 'color-mix(in srgb, currentColor 15%, transparent)';

const focusRing = `2px solid ${color.Other.FocusRing}`;
const narrowGutter = config.space.S400;
const wideGutter = toRem(40);
/** What is left of a gutter beside the place the scrollbar always has. */
const beforeScrollbar = (gutter: string) => `calc(${gutter} - ${config.space.S400})`;
const faceSize = 44;
/** What a tab has beside its words: its highlight reaches beyond them. */
const tabSide = toRem(12);

export const Frame = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 0',
  minWidth: 0,
  minHeight: 0,
  containerName: page,
  containerType: 'inline-size',
});

export const Head = style({
  gap: config.space.S200,
  '@container': { [roomy]: { paddingLeft: wideGutter } },
  selectors: { '&[data-phone=true]': { paddingLeft: config.space.S100, paddingRight: toRem(12) } },
});
export const Title = style({ flex: '1 1 0', minWidth: 0 });

// The row of tabs: what does not fit scrolls away under its ends.
export const Tabs = style({
  position: 'relative',
  zIndex: 1,
  display: 'flex',
  alignItems: 'stretch',
  flexShrink: 0,
  boxSizing: 'border-box',
  // Always: a server's name typed in it moves nothing below.
  height: toRem(GROUP_HEADING + LINE),
  boxShadow: `inset 0 -1px ${hairline}`,
  paddingRight: config.space.S200,
});
export const TabsWindow = style({
  position: 'relative',
  display: 'flex',
  flex: '0 1 auto',
  minWidth: 0,
});
const edge = 'linear-gradient';
export const TabList = style({
  display: 'flex',
  minWidth: 0,
  overflowX: 'auto',
  overflowY: 'hidden',
  scrollbarWidth: 'none',
  overscrollBehaviorX: 'contain',
  paddingLeft: `calc(${narrowGutter} - ${tabSide})`,
  '@container': { [roomy]: { paddingLeft: `calc(${wideGutter} - ${tabSide})` } },
  selectors: {
    '&::-webkit-scrollbar': { display: 'none' },
    '&[data-before=true]': {
      maskImage: `${edge}(to right, transparent ${toRem(32)}, black ${toRem(64)})`,
    },
    '&[data-after=true]': {
      maskImage: `${edge}(to left, transparent ${toRem(28)}, black ${toRem(60)})`,
    },
    '&[data-before=true][data-after=true]': {
      maskImage: `${edge}(to right, transparent ${toRem(32)}, black ${toRem(
        64
      )}, black calc(100% - ${toRem(60)}), transparent calc(100% - ${toRem(28)}))`,
    },
  },
});
export const TabBox = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'stretch',
  flexShrink: 0,
  borderRadius: `${config.radii.R400} ${config.radii.R400} 0 0`,
  selectors: {
    '&:hover': { backgroundColor: faint },
    '&[data-chosen=true]::after': {
      content: '',
      position: 'absolute',
      left: tabSide,
      right: tabSide,
      bottom: 0,
      height: toRem(3),
      borderRadius: `${toRem(2)} ${toRem(2)} 0 0`,
      backgroundColor: color.Primary.Main,
      pointerEvents: 'none',
    },
  },
});
export const Tab = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(8),
  padding: `0 ${tabSide}`,
  borderRadius: 'inherit',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  opacity: 0.72,
  selectors: {
    '&:hover, &[aria-selected=true]': { opacity: 1 },
    '&:focus-visible': { outline: focusRing, outlineOffset: toRem(-3), opacity: 1 },
  },
});
/** The icons beside small words. */
const smallIcon = { width: toRem(16), height: toRem(16) };
globalStyle(`${Tab} svg`, smallIcon);
export const TabName = style({
  fontWeight: config.fontWeight.W500,
  maxWidth: toRem(236),
  overflow: 'hidden',
  textOverflow: 'ellipsis',
});
export const TakeAway = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  alignSelf: 'center',
  width: toRem(24),
  height: toRem(24),
  marginLeft: toRem(-8),
  marginRight: toRem(8),
  borderRadius: config.radii.R300,
  cursor: 'pointer',
  selectors: {
    '&:hover': { backgroundColor: faint },
    '&:focus-visible': { outline: focusRing },
  },
  '@media': {
    [coarse]: {
      '::before': { content: '', position: 'absolute', inset: `${toRem(-10)} ${toRem(-6)}` },
    },
  },
});
const Scroller = style({
  position: 'absolute',
  top: 0,
  bottom: 0,
  width: toRem(32),
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: 'pointer',
});
export const ScrollBack = style([Scroller, { left: 0 }]);
export const ScrollOn = style([Scroller, { right: 0 }]);

export const Add = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(8),
  flexShrink: 0,
  padding: `0 ${tabSide}`,
  borderRadius: `${config.radii.R400} ${config.radii.R400} 0 0`,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  opacity: 0.72,
  selectors: {
    '&:hover': { opacity: 1, backgroundColor: faint },
    '&:focus-visible': { outline: focusRing, outlineOffset: toRem(-3), opacity: 1 },
  },
});
globalStyle(`${Add} svg`, smallIcon);
export const AddWords = style({
  fontWeight: config.fontWeight.W500,
  '@container': { [compact]: { display: 'none' } },
});
export const AddForm = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  flexShrink: 0,
  marginLeft: 'auto',
  // The line is the last pixel of the row.
  marginBottom: toRem(LINE),
  paddingLeft: config.space.S200,
  '@container': {
    [compact]: { flex: '1 1 0', minWidth: 0, padding: `0 ${config.space.S200}` },
  },
});
/** While a server's name is typed in a narrow page, it has the row to itself. */
export const TabsBeside = style({
  display: 'contents',
  '@container': {
    [compact]: { selectors: { '&[data-adding=true]': { display: 'none' } } },
  },
});

const FieldBox = style({
  display: 'flex',
  alignItems: 'center',
  minWidth: 0,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  cursor: 'text',
  selectors: { '&:focus-within': { boxShadow: `0 0 0 2px ${color.Other.FocusRing}` } },
});
export const NameField = style([
  FieldBox,
  {
    width: toRem(193),
    height: toRem(BUTTON),
    '@container': { [compact]: { width: 'auto', flex: '1 1 0' } },
  },
]);
export const Input = style({
  flex: '1 1 0',
  minWidth: 0,
  width: '100%',
  height: '100%',
  padding: `0 ${toRem(12)}`,
  border: 'none',
  outline: 'none',
  background: 'none',
  color: 'inherit',
  fontFamily: 'inherit',
  fontSize: toRem(15),
  textOverflow: 'ellipsis',
  selectors: { '&::placeholder': { color: 'inherit', opacity: 0.6 } },
  // A phone zooms into a field with smaller letters.
  '@media': { [coarse]: { fontSize: toRem(16) } },
});

export const Body = style({ position: 'relative', flex: '1 1 0', minHeight: 0 });
export const Column = style({
  maxWidth: toRem(900),
  padding: `${toRem(16)} ${beforeScrollbar(narrowGutter)} ${toRem(64)} ${narrowGutter}`,
  boxSizing: 'content-box',
  outline: 'none',
  '@container': {
    [roomy]: { paddingLeft: wideGutter, paddingRight: beforeScrollbar(wideGutter) },
  },
});

export const Find = style([
  FieldBox,
  {
    gap: toRem(4),
    height: toRem(44),
    paddingLeft: toRem(12),
    paddingRight: toRem(6),
  },
]);
globalStyle(`${Find} ${Input}`, { paddingLeft: toRem(6) });
export const FindEnd = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  flexShrink: 0,
});

// With large letters the count goes below the choices.
export const Tools = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S300,
  padding: `${toRem(LINE_DISTANCE)} 0`,
  borderBottom: `1px solid ${hairline}`,
});
export const Kinds = style({
  display: 'inline-flex',
  flexWrap: 'wrap',
  flexShrink: 0,
  maxWidth: '100%',
  padding: toRem(3),
  gap: toRem(2),
  borderRadius: toRem(9),
  backgroundColor: color.SurfaceVariant.Container,
});
export const KindOne = style({
  padding: `${toRem(5)} ${toRem(12)}`,
  borderRadius: toRem(6),
  cursor: 'pointer',
  opacity: 0.78,
  selectors: {
    '&:hover': { opacity: 1 },
    '&[aria-pressed=true]': { opacity: 1, backgroundColor: chosen },
    '&:focus-visible': { outline: focusRing },
  },
  '@media': { [coarse]: { padding: `${toRem(8)} ${toRem(12)}` } },
});
export const KindName = style({ fontWeight: config.fontWeight.W500 });
export const Number = style({
  flex: `1 1 ${toRem(56)}`,
  opacity: config.opacity.P300,
  textAlign: 'right',
});

// Its button goes below the words where there is no room beside them.
export const Notice = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: toRem(12),
  margin: `${toRem(LINE_DISTANCE)} 0`,
  padding: `${toRem(10)} ${toRem(14)}`,
  borderRadius: toRem(10),
  backgroundColor: color.SurfaceVariant.Container,
});
export const NoticeWords = style({
  flex: noticeWords,
  minWidth: 0,
  overflowWrap: 'anywhere',
});
export const Alone = style({ marginTop: toRem(17) });

export const List = style({
  listStyle: 'none',
  margin: 0,
  padding: 0,
  selectors: { '&[data-dim=true]': { opacity: 0.45 } },
});

// Rows reach a little beyond the column, so that their highlight does not
// touch the pictures. What is out of sight is not laid out.
const beyond = toRem(10);
export const Row = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  margin: `0 calc(-1 * ${beyond})`,
  // The line below is part of the row.
  padding: `${toRem(LINE_DISTANCE)} ${beyond} ${toRem(LINE_DISTANCE + LINE)}`,
  borderRadius: config.radii.R400,
  contentVisibility: 'auto',
  containIntrinsicSize: `auto ${toRem(faceSize)}`,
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
  },
});
export const Face = style({
  flexShrink: 0,
  width: toRem(faceSize),
  height: toRem(faceSize),
  borderRadius: '25%',
});
export const Lamp = style([
  Face,
  { display: 'flex', alignItems: 'center', justifyContent: 'center' },
]);
export const RowText = style({
  flex: '1 1 0',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 1,
});
// Where the letters leave the name no room, "Join" goes below it.
globalStyle(Row, { '@container': { [squeezed]: { flexWrap: 'wrap' } } });
globalStyle(`${Row} > ${RowText}`, { '@container': { [squeezed]: { flexBasis: toRem(100) } } });
globalStyle(`${Row} > ${RowText} ~ :last-child`, {
  '@container': { [squeezed]: { marginLeft: 'auto' } },
});
export const RowTitle = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minWidth: 0,
  minHeight: toRem(22),
  // The name keeps the first line, before "Space".
  '@container': { [squeezed]: { flexWrap: 'wrap' } },
});
export const RowName = style({
  minWidth: 0,
  fontSize: toRem(15),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W500,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  // Cut at its own end, whichever way it is written.
  unicodeBidi: 'plaintext',
  textAlign: 'left',
});
// The whole row opens the room; what else stands in it lies above this.
export const RowOpen = style([
  RowName,
  {
    cursor: 'pointer',
    outline: 'none',
    selectors: {
      '&::after': { content: '', position: 'absolute', inset: 0 },
      '&:focus-visible::after': {
        outline: focusRing,
        outlineOffset: toRem(-2),
        borderRadius: config.radii.R400,
      },
    },
  },
]);
export const Tag = style({
  flexShrink: 0,
  display: 'inline-flex',
  padding: `${toRem(1)} ${toRem(6)}`,
  borderRadius: toRem(5),
  backgroundColor: color.SurfaceVariant.Container,
  whiteSpace: 'nowrap',
});
export const Problem = style({ color: color.Critical.Main, overflowWrap: 'anywhere' });
export const Count = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  opacity: config.opacity.P300,
  whiteSpace: 'nowrap',
  '@container': { [compact]: { display: 'none' } },
});
globalStyle(`${Count} svg`, smallIcon);
// Numbers and buttons stand under each other from row to row.
export const Action = style({
  position: 'relative',
  zIndex: 1,
  display: 'flex',
  justifyContent: 'flex-end',
  alignItems: 'center',
  gap: toRem(6),
  flexShrink: 0,
  minWidth: toRem(70),
  whiteSpace: 'nowrap',
  '@container': { [compact]: { minWidth: 0 } },
});
/** Says that the account is in the room. */
export const Joined = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  opacity: 0.9,
});
globalStyle(`${Joined} svg`, smallIcon);
export const Quiet = style({ opacity: config.opacity.P300 });

export const End = style({
  display: 'flex',
  justifyContent: 'center',
  padding: `${toRem(20)} 0`,
});

export const Waiting = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  padding: `${toRem(LINE_DISTANCE)} 0`,
  borderBottom: `1px solid ${hairline}`,
});
const WaitingShape = style({ backgroundColor: color.SurfaceVariant.Container });
export const WaitingFace = style([
  WaitingShape,
  { width: toRem(faceSize), height: toRem(faceSize), borderRadius: '25%', flexShrink: 0 },
]);
export const WaitingLines = style({ flex: '1 1 0', display: 'grid', gap: toRem(8) });
export const WaitingLine = style([WaitingShape, { borderRadius: toRem(4) }]);
