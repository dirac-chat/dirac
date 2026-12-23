import { style } from '@vanilla-extract/css';
import { DefaultReset, FocusOutline, color, config, toRem } from 'folds';
import {
  EMOJI_SIZE,
  GROUP_PADDING,
  NAME_DISTANCE,
  NAME_HEIGHT,
  STICKER_SIZE,
} from '../boardLayout';

/** The board by itself. In a sheet the sheet takes its frame off (`Drawer.css.ts`). */
export const Base = style({
  display: 'flex',
  width: toRem(432),
  maxWidth: `calc(100vw - ${toRem(32)})`,
  height: toRem(450),
  overflow: 'hidden',
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R400,
  boxShadow: config.shadow.E200,
});
/** The board as a part of the page: it fills its place. */
export const BaseInline = style({
  width: '100%',
  maxWidth: 'none',
  height: '100%',
  border: 'none',
  borderRadius: 0,
  boxShadow: 'none',
});

export const Main = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 0px',
  minWidth: 0,
});
export const Header = style({
  flexShrink: 0,
  padding: `${config.space.S300} ${config.space.S300} 0`,
});

export const Groups = style({
  flex: '1 1 0px',
  minWidth: 0,
  minHeight: 0,
  // The board itself keeps in place what is in sight.
  overflowAnchor: 'none',
});
export const Group = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: toRem(NAME_DISTANCE),
  padding: `${toRem(GROUP_PADDING)} 0`,
});
export const GroupName = style({
  position: 'sticky',
  top: config.space.S200,
  zIndex: 1,
  flexShrink: 0,
  maxWidth: `calc(100% - ${config.space.S400})`,
  height: toRem(NAME_HEIGHT),
  padding: `${config.space.S100} ${config.space.S200}`,
  borderRadius: config.radii.Pill,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
/** A group in a list that knows where each one stands. */
export const PlacedGroup = style({ position: 'absolute', left: 0, right: 0 });
export const GroupItems = style({
  position: 'relative',
  display: 'flex',
  flexWrap: 'wrap',
  alignContent: 'flex-start',
  justifyContent: 'center',
  maxWidth: '100%',
});

const Item = style([
  DefaultReset,
  FocusOutline,
  {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    borderRadius: config.radii.R400,
    cursor: 'pointer',
    ':hover': { backgroundColor: color.Surface.ContainerHover },
  },
]);
export const EmojiItem = style([
  Item,
  {
    width: toRem(EMOJI_SIZE),
    height: toRem(EMOJI_SIZE),
    fontSize: toRem(32),
    lineHeight: toRem(32),
  },
]);
export const StickerItem = style([
  Item,
  { width: toRem(STICKER_SIZE), height: toRem(STICKER_SIZE) },
]);

export const Preview = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  flexShrink: 0,
  height: toRem(48),
  margin: `0 ${config.space.S300} ${config.space.S300}`,
  padding: config.space.S200,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
export const PreviewEmoji = style({
  flexShrink: 0,
  width: toRem(32),
  height: toRem(32),
  fontSize: toRem(32),
  lineHeight: toRem(32),
  textAlign: 'center',
});

export const Sidebar = style({ flexShrink: 0, width: toRem(54) });
export const SidebarStack = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S100,
});
export const SidebarContent = style([SidebarStack, { padding: `${config.space.S200} 0` }]);
export const SidebarDivider = style({ width: toRem(18) });

/** How high the eight kinds of emoji are, with the line over them. */
const KINDS_HEIGHT = 1 + 8 * (4 + 40);
/** What of that is always in sight: the line, the first button and the edge of the next. */
const KINDS_SHOWN = 1 + 4 + 40 + 4 + 12;
/** Holds the kinds of emoji at the lower edge while there is too much above them. */
export const SidebarKinds = style([
  SidebarStack,
  {
    alignSelf: 'stretch',
    position: 'sticky',
    bottom: toRem(KINDS_SHOWN - KINDS_HEIGHT),
    zIndex: 1,
    backgroundColor: color.Surface.Container,
  },
]);

export const NoStickerPacks = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S300,
  padding: `${toRem(60)} ${config.space.S500}`,
});
