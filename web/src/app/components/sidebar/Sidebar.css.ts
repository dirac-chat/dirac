import { createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';

const reducedMotion = '(prefers-reduced-motion: reduce)';
const RAIL = toRem(66);
/** How far a tile under the pointer comes out. */
const OUT = toRem(4);

/** The size of the tiles, which an open folder makes smaller. */
const folderTile = createVar();
const tile = fallbackVar(folderTile, toRem(42));
/** From the edge of a tile to the edge of the rail. */
const aside = `calc((${RAIL} - ${tile}) / 2)`;

export const Sidebar = style([
  DefaultReset,
  { display: 'flex', flexDirection: 'column', flexShrink: 0, width: RAIL, height: '100%' },
]);

/** What scrolls between the fixed ends of the rail. */
export const SidebarScroll = style({
  flex: '1 1 0',
  minHeight: 0,
  overflowX: 'hidden',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  scrollbarWidth: 'none',
  '::-webkit-scrollbar': { display: 'none' },
});

export const SidebarStack = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: config.space.S300,
    width: '100%',
    padding: `${config.space.S300} 0`,
  },
]);

/** What a dragged tile can be dropped on shows where it would go. */
export const DropTarget = style({
  selectors: {
    '&:is([data-drop-above=true], [data-drop-below=true])::after': {
      content: '',
      position: 'absolute',
      left: '50%',
      // Also between two accounts, whose gap is as wide as the rail.
      width: `min(100%, ${toRem(42)})`,
      height: 2,
      borderRadius: 1,
      transform: 'translateX(-50%)',
      backgroundColor: color.Primary.Main,
      pointerEvents: 'none',
      zIndex: 1,
    },
    '&[data-drop-above=true]::after': { top: toRem(-6) },
    '&[data-drop-below=true]::after': { bottom: 0 },
    '&[data-drop-child=true]::after': {
      content: '',
      position: 'absolute',
      inset: 0,
      borderRadius: '25%',
      boxShadow: `inset 0 0 0 2px ${color.Primary.Main}`,
      pointerEvents: 'none',
      zIndex: 1,
    },
  },
});

export const SidebarItem = style([
  DefaultReset,
  DropTarget,
  {
    position: 'relative',
    display: 'flex',
    flexShrink: 0,
    alignSelf: 'center',
    width: tile,
    border: 'none',
    borderRadius: '25%',
    outline: 'none',
    background: 'none',
    color: 'inherit',
    cursor: 'pointer',
    transition: 'transform 200ms ease-out, opacity 150ms ease-out',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
      '&:hover': { transform: `translateX(${OUT})` },
      // Taken by the mouse or a finger, it leaves its place as it was, but faint.
      '&[data-drag-source=true]': { opacity: 0.35, transform: 'none' },
      '&:hover, &:focus-visible': { textDecoration: 'none' },
      '&:focus-visible': { outline: `${toRem(2)} solid ${color.Other.FocusRing}` },
      '&[aria-disabled=true]': { cursor: 'default' },
      // Held by a finger it is lifted, or opens its menu.
      ':root[data-pointer=touch] &': {
        userSelect: 'none',
        WebkitUserSelect: 'none',
        WebkitTouchCallout: 'none',
      },
    },
    '@media': {
      [reducedMotion]: { transition: 'none' },
      // A finger meets the tile over the whole width of the rail.
      '(pointer: coarse)': {
        '::before': { content: '', position: 'absolute', inset: `0 calc(-1 * ${aside})` },
      },
    },
  },
]);

/** The bar at the edge of the rail beside a tile pointed at, and a longer one beside the open one. */
export const SidebarItemBar = style({
  position: 'absolute',
  top: '50%',
  left: `calc(-1 * ${aside})`,
  width: toRem(3),
  height: 0,
  borderRadius: `0 ${toRem(3)} ${toRem(3)} 0`,
  transform: 'translateY(-50%)',
  backgroundColor: diracColor.RailMarker,
  pointerEvents: 'none',
  transition: 'height 200ms ease-out, transform 200ms ease-out',
  selectors: {
    // It stays at the edge while its tile comes out.
    [`${SidebarItem}:hover > &`]: { height: toRem(16), transform: `translate(-${OUT}, -50%)` },
    [`${SidebarItem}[data-selected=true] > &`]: { height: toRem(24) },
  },
  '@media': {
    [reducedMotion]: { transition: 'none' },
  },
});

/** On the upper right corner of its tile, set off from it as the shield of an account is. */
export const SidebarItemBadge = style({
  position: 'absolute',
  top: toRem(-4),
  right: toRem(-4),
  zIndex: 1,
  display: 'flex',
  borderRadius: config.radii.Pill,
  boxShadow: `0 0 0 ${toRem(2)} ${diracColor.Rail}`,
  pointerEvents: 'none',
  selectors: {
    // A dot, half as large, stays as near to the corner.
    '&[data-dot=true]': { top: toRem(-1), right: toRem(-1) },
    '[data-active-group=true] &': { boxShadow: `0 0 0 ${toRem(2)} ${diracColor.RailGroup}` },
  },
});

export const SidebarAvatar = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderRadius: '25%',
    userSelect: 'none',
    selectors: {
      '&[data-size="200"]': { width: toRem(16), height: toRem(16) },
      '&[data-size="300"]': { width: toRem(34), height: toRem(34) },
      '&[data-size="400"]': { width: tile, height: tile },
      '&[data-radii="300"]': { borderRadius: config.radii.R300 },
    },
  },
]);

const surface = {
  backgroundColor: diracColor.RailTile,
  border: `${config.borderWidth.B300} solid ${diracColor.RailGroupLine}`,
};

/** A tile without a picture. */
export const SidebarAvatarOutlined = style({
  ...surface,
  selectors: {
    '*:hover > &': { backgroundColor: diracColor.RailTileHover },
    '[data-selected=true] > &': { backgroundColor: diracColor.RailTileSelected },
  },
});

/** Closed, a folder is a tile with its first four spaces in small. */
export const SidebarFolder = style([
  DefaultReset,
  {
    ...surface,
    position: 'relative',
    flexShrink: 0,
    width: toRem(42),
    borderRadius: toRem(10.5),
    selectors: {
      '&[data-state=Close]': {
        display: 'grid',
        gridTemplateColumns: `repeat(2, ${toRem(16)})`,
        gridAutoRows: toRem(16),
        placeContent: 'start center',
        gap: toRem(2),
        height: toRem(42),
        paddingTop: toRem(3),
        overflow: 'hidden',
        fontSize: toRem(8),
        lineHeight: 1,
      },
      '&[data-state=Open]': {
        vars: { [folderTile]: toRem(34) },
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: config.space.S200,
        padding: `${toRem(3)} 0`,
      },
      '*:hover > &[data-state=Close]': { backgroundColor: diracColor.RailTileHover },
    },
  },
  DropTarget,
]);
globalStyle(`${SidebarFolder}[data-state=Close] > :nth-child(n + 5)`, { display: 'none' });
