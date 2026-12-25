import { style } from '@vanilla-extract/css';
import { DefaultReset, FocusOutline, color, config, toRem } from 'folds';
import {
  EMOJI_SIZE,
  GROUP_PADDING,
  NAME_DISTANCE,
  NAME_HEIGHT,
  STICKER_SIZE,
} from '../boardLayout';

/** The colors of what lies on the page, and of what lies on that. */
const surface = (role: 'Surface' | 'SurfaceVariant') => ({
  color: color[role].OnContainer,
  backgroundColor: color[role].Container,
});
const square = (size: number) => ({ width: toRem(size), height: toRem(size) });
/** An emoji as text, or the name that stands in for a picture. */
const glyph = { lineHeight: toRem(32), fontSize: toRem(32) };

/** The board by itself. In a sheet the sheet takes its frame off (`Drawer.css.ts`). */
export const Base = style({
  ...surface('Surface'),
  display: 'flex',
  overflow: 'hidden',
  width: toRem(432),
  maxWidth: `calc(100vw - ${toRem(32)})`,
  height: toRem(450),
  boxShadow: config.shadow.E200,
  borderRadius: config.radii.R400,
  borderStyle: 'solid',
  borderWidth: config.borderWidth.B300,
  borderColor: color.Surface.ContainerLine,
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
  ...surface('SurfaceVariant'),
  position: 'sticky',
  top: config.space.S200,
  zIndex: 1,
  flexShrink: 0,
  // In the middle; one too long to break begins at the edge.
  margin: '0 auto',
  minHeight: toRem(NAME_HEIGHT),
  borderRadius: config.radii.Pill,
  padding: `${config.space.S100} ${config.space.S200}`,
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
    ...glyph,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    cursor: 'pointer',
    borderRadius: config.radii.R400,
    ':hover': { backgroundColor: color.Surface.ContainerHover },
  },
]);
export const EmojiItem = style([Item, square(EMOJI_SIZE)]);
export const StickerItem = style([Item, square(STICKER_SIZE)]);

export const Preview = style({
  ...surface('SurfaceVariant'),
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  flexShrink: 0,
  height: toRem(48),
  padding: config.space.S200,
  margin: `0 ${config.space.S300} ${config.space.S300}`,
  borderRadius: config.radii.R400,
});
export const PreviewEmoji = style({
  ...square(32),
  ...glyph,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  // Beside a long shortcode it gives way, too.
  minWidth: 0,
});

/** A picture of a pack, once it is there; until then its name takes the place it needs. */
const picture = (size: number) => style({ ...square(size), objectFit: 'contain' });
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
  textAlign: 'center',
  padding: `${toRem(60)} ${config.space.S500}`,
});
export const NoStickerPacksIcon = style({ marginBottom: config.space.S300 });
