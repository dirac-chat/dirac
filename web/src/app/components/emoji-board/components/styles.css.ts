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
  // In the middle; one too long to break begins at the edge.
  margin: '0 auto',
  minHeight: toRem(NAME_HEIGHT),
  padding: `${config.space.S100} ${config.space.S200}`,
  borderRadius: config.radii.Pill,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
/** An unseen name in the list, to try out how high one is. */
export const NameGauge = style({ position: 'absolute', top: 0, left: 0, visibility: 'hidden' });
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
    // Of an emoji, and of the name that stands in for a picture.
    fontSize: toRem(32),
    lineHeight: toRem(32),
    borderRadius: config.radii.R400,
    cursor: 'pointer',
    ':hover': { backgroundColor: color.Surface.ContainerHover },
  },
]);
export const EmojiItem = style([Item, { width: toRem(EMOJI_SIZE), height: toRem(EMOJI_SIZE) }]);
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
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  // Beside a long shortcode it gives way, too.
  minWidth: 0,
  width: toRem(32),
  height: toRem(32),
  fontSize: toRem(32),
  lineHeight: toRem(32),
});

/** A picture of a pack, once it is there; until then its name takes the place it needs. */
const picture = (size: number) =>
  style({ width: toRem(size), height: toRem(size), objectFit: 'contain' });
export const SidebarPicture = picture(24);
export const EmojiPicture = picture(32);
export const StickerPicture = picture(96);

export const Sidebar = style({
  flexShrink: 0,
  width: toRem(54),
  backgroundColor: color.Surface.Container,
});
export const SidebarStack = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S100,
});
export const SidebarContent = style([SidebarStack, { padding: `${config.space.S200} 0` }]);
export const SidebarDivider = style({ width: toRem(18) });

/** How much of the column's height the kinds may reach beyond its lower edge. */
const KINDS_BEYOND = 0.67;
/** Holds the first of the kinds of emoji in sight while there is too much above them. */
export const SidebarKinds = style([
  SidebarStack,
  {
    alignSelf: 'stretch',
    position: 'sticky',
    bottom: `${-100 * KINDS_BEYOND}%`,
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
