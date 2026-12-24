import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** The height of the strip in a person's colors, beside what was clicked and on a sheet. */
const STRIP = { card: 60, sheet: 72 };

/** The side of a person's picture. */
export const FACE = 84;

/**
 * The height of the strip with a banner on it: all of a banner of 3 to 1. On a
 * wide sheet it stops at the most, and the middle of the banner shows.
 */
const BANNER = { card: 113, share: 'calc(100cqw / 3)', most: 150 };

const line = 'color-mix(in srgb, currentColor 10%, transparent)';
const faint = 'color-mix(in srgb, currentColor 6%, transparent)';
const moves = '(prefers-reduced-motion: no-preference)';
const focus = { outline: `2px solid ${color.Other.FocusRing}`, outlineOffset: toRem(-2) };
const sheet = '[data-sheet=true] &';

// --- Where it stands.

export const Place = style({ position: 'fixed', zIndex: config.zIndex.Max });

export const Frame = style({
  boxSizing: 'border-box',
  width: toRem(340),
  maxWidth: 'calc(100vw - 20px)',
  maxHeight: 'calc(100vh - 20px)',
  overflowX: 'hidden',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  containerType: 'inline-size',
  borderRadius: toRem(8),
  border: `1px solid ${color.Surface.ContainerLine}`,
  boxShadow: config.shadow.E300,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  outline: 'none',
});

/** The place on a sheet from below. */
export const Sheet = style({ containerType: 'inline-size', outline: 'none' });

export const Card = style({ padding: `0 ${toRem(16)} ${toRem(10)}`, outline: 'none' });

// --- The strip.

export const Strip = style({
  position: 'relative',
  height: toRem(STRIP.card),
  margin: `0 ${toRem(-16)}`,
  // Not `hidden`: the focus could still scroll it, by what the picture is wider.
  overflow: ['hidden', 'clip'],
  backgroundImage:
    'linear-gradient(100deg, color-mix(in oklab, currentColor 74%, black), color-mix(in oklab, currentColor 84%, white))',
  selectors: {
    [sheet]: { height: toRem(STRIP.sheet) },
    '&&[data-banner=true]': {
      height: [toRem(BANNER.card), `min(${BANNER.share}, ${toRem(BANNER.most)})`],
    },
  },
  // Only a banner that comes later moves it: a card that opens has its height,
  // while some browsers still work out its width.
  '@media': {
    [moves]: { selectors: { '&[data-grows=true]': { transition: 'height 150ms ease-out' } } },
  },
});

const fill = { position: 'absolute', maxWidth: 'none', pointerEvents: 'none' } as const;

/** The picture, blurred first and then drawn out: three times as far sideways as up and down. */
export const Blurred = style({
  ...fill,
  left: toRem(-130),
  top: toRem(-48),
  width: `calc((100% + ${toRem(260)}) / 3)`,
  height: `calc(100% + ${toRem(96)})`,
  transform: 'scaleX(3)',
  transformOrigin: '0 0',
  filter: 'blur(22px) contrast(0.76) saturate(1.95)',
  // A picture without colors lets the person's own show through.
  selectors: { '&[data-colorless=true]': { opacity: 0.5, filter: 'blur(22px)' } },
});

export const Plates = style({
  position: 'absolute',
  top: toRem(8),
  right: toRem(8),
  display: 'flex',
  gap: toRem(6),
  // The plate with words would lie under the handle.
  selectors: { '[data-sheet=true] &[data-own=true]': { top: toRem(20) } },
});

export const Plate = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: toRem(32),
  height: toRem(32),
  padding: 0,
  borderRadius: toRem(9),
  backgroundColor: 'rgb(0 0 0 / 56%)',
  // On a banner full of detail what stands here would be lost otherwise.
  backdropFilter: 'blur(8px)',
  color: 'white',
  selectors: {
    [sheet]: { width: toRem(40), height: toRem(40) },
    'button&': { cursor: 'pointer' },
    'button&:hover, button&[aria-expanded=true]': { backgroundColor: 'rgb(0 0 0 / 78%)' },
    'button&:focus-visible': { outline: '2px solid white', outlineOffset: toRem(-3) },
  },
});

/** A plate with words on it. */
export const BannerPlate = style({
  selectors: {
    '&&': { width: 'auto', gap: toRem(6), padding: `0 ${toRem(10)}`, whiteSpace: 'nowrap' },
  },
});

/** Fills its plate, to the corners. */
export const PlateFace = style({
  selectors: { '&&': { width: '100%', height: '100%', borderRadius: 'inherit' } },
});

// --- Who it is.

export const Who = style({
  position: 'relative',
  display: 'flex',
  gap: toRem(14),
  selectors: {
    // A banner can end within a pixel of the screen, and would show a line of
    // the colors behind it there.
    '&::before': {
      content: '',
      position: 'absolute',
      inset: `-1px ${toRem(-16)} auto`,
      height: 2,
      backgroundColor: color.Surface.Container,
    },
  },
});

export const Face = style({
  flexShrink: 0,
  position: 'relative',
  width: toRem(FACE),
  height: toRem(FACE),
  margin: `${toRem(-30)} 0 0 ${toRem(-2)}`,
  borderRadius: '25%',
  backgroundColor: color.Surface.Container,
  boxShadow: `0 0 0 ${toRem(4)} ${color.Surface.Container}`,
});

export const Picture = style({
  display: 'block',
  position: 'relative',
  width: '100%',
  height: '100%',
  padding: 0,
  borderRadius: '25%',
  overflow: 'hidden',
  selectors: {
    'button&': { cursor: 'zoom-in' },
    'button&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
    // An edge of its own, for a picture in the color of the card.
    '&::after': {
      content: '',
      position: 'absolute',
      inset: 0,
      borderRadius: '25%',
      boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color.Surface.OnContainer} 14%, transparent)`,
    },
  },
});

export const Initial = style({
  fontSize: toRem(25),
  lineHeight: toRem(30),
  fontWeight: config.fontWeight.W600,
});

/** What stands on a person's picture without being a part of it hangs on this. */
export const UserAvatarContainer = style({
  position: 'absolute',
  inset: `0 0 0 ${toRem(1)}`,
  pointerEvents: 'none',
});

export const Words = style({
  flexGrow: 1,
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(1),
  paddingTop: toRem(7),
});

export const Name = style({
  margin: 0,
  fontSize: toRem(18),
  lineHeight: toRem(24),
  fontWeight: config.fontWeight.W600,
  overflowWrap: 'anywhere',
});

export const Shield = style({
  display: 'inline-flex',
  marginLeft: toRem(6),
  verticalAlign: toRem(-3),
  color: color.Success.Main,
});

export const Address = style({
  marginLeft: toRem(-4),
  padding: `${toRem(1)} ${toRem(4)}`,
  borderRadius: toRem(5),
  fontSize: toRem(12),
  lineHeight: toRem(18),
  textAlign: 'left',
  overflowWrap: 'anywhere',
  cursor: 'pointer',
  opacity: 0.78,
  selectors: {
    '&:hover': { opacity: 1, backgroundColor: faint },
    '&:focus-visible': { opacity: 1, ...focus },
  },
});

export const SameName = style({
  margin: 0,
  paddingTop: toRem(3),
  fontSize: toRem(12),
  lineHeight: toRem(18),
  overflowWrap: 'anywhere',
});

export const Status = style({
  margin: 0,
  paddingTop: toRem(3),
  fontSize: toRem(12),
  lineHeight: toRem(18),
  overflowWrap: 'anywhere',
});

// --- What one can do.

export const Main = style({ display: 'flex', flexDirection: 'column', paddingTop: toRem(14) });

/** The one button of a card is as high as a thumb needs on a sheet. */
export const MainButton = style({ selectors: { [sheet]: { minHeight: toRem(48) } } });

export const Problem = style({
  margin: `${toRem(10)} 0 0`,
  color: color.Critical.Main,
  overflowWrap: 'anywhere',
});

export const Notice = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: `${toRem(8)} ${toRem(12)}`,
  marginTop: toRem(10),
  padding: `${toRem(10)} ${toRem(12)}`,
  borderRadius: toRem(9),
  backgroundColor: faint,
  selectors: {
    '&[data-tone=warning]': {
      backgroundColor: `color-mix(in srgb, ${color.Warning.Main} 14%, transparent)`,
    },
    '&[data-tone=critical]': {
      backgroundColor: `color-mix(in srgb, ${color.Critical.Main} 14%, transparent)`,
    },
  },
});

export const NoticeWords = style({
  flex: '1 1 0',
  minWidth: 0,
  overflowWrap: 'anywhere',
});

export const NoticeTitle = style({ fontWeight: config.fontWeight.W500 });

export const NoticeField = style({ flexBasis: '100%' });

export const Shared = style({ marginTop: toRem(10), selectors: { '&:empty': { margin: 0 } } });

export const Lines = style({ paddingTop: toRem(12) });

export const Line = style({
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: toRem(12),
  width: '100%',
  minHeight: toRem(46),
  padding: `${toRem(6)} 0`,
  borderTop: `1px solid ${line}`,
  textAlign: 'left',
  selectors: {
    'button&': { cursor: 'pointer' },
    'button&:focus-visible': focus,
  },
});

export const LineLabel = style({ minWidth: 0, overflowWrap: 'anywhere' });

export const Role = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(8),
  minWidth: 0,
  maxWidth: '60%',
});

export const RoleProblem = style({
  margin: 0,
  paddingBottom: toRem(8),
  color: color.Critical.Main,
  overflowWrap: 'anywhere',
});

export const RoleButton = style({
  minWidth: 0,
  selectors: { [sheet]: { minHeight: toRem(48) } },
});

export const RoleDot = style({
  flexShrink: 0,
  width: toRem(9),
  height: toRem(9),
  borderRadius: '50%',
});

export const Rooms = style({ margin: `0 ${toRem(-8)}`, paddingBottom: toRem(6) });

export const RoomRow = style({
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  gap: toRem(10),
  width: '100%',
  minHeight: toRem(38),
  padding: `0 ${toRem(8)}`,
  borderRadius: toRem(6),
  textAlign: 'left',
  cursor: 'pointer',
  selectors: {
    '&:hover': { backgroundColor: faint },
    '&:focus-visible': focus,
    [sheet]: { minHeight: toRem(48) },
  },
});

export const RoomTag = style({
  flexShrink: 0,
  padding: `${toRem(1)} ${toRem(6)}`,
  borderRadius: toRem(5),
  backgroundColor: color.SurfaceVariant.Container,
});

// --- A question in place of all that.

export const Question = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(10),
  marginTop: toRem(14),
  paddingTop: toRem(14),
  borderTop: `1px solid ${line}`,
  outline: 'none',
});

export const QuestionTitle = style({
  margin: 0,
  fontSize: toRem(15),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W600,
  overflowWrap: 'anywhere',
});

export const QuestionActs = style({
  display: 'flex',
  justifyContent: 'flex-end',
  gap: toRem(10),
});

export const QuestionProblem = style([Problem, { margin: 0 }]);

export const MenuScroll = style({ maxHeight: 'calc(100vh - 20px)', overflowY: 'auto' });

export const MenuGroup = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(4),
  padding: toRem(4),
});

export const MenuHeading = style({
  padding: `${toRem(6)} ${toRem(8)} ${toRem(2)}`,
  fontWeight: config.fontWeight.W600,
  overflowWrap: 'anywhere',
  opacity: 0.75,
});
