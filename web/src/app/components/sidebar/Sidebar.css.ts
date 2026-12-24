import { createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';

const TILE = toRem(42);
/** How far a tile under the pointer comes out. */
const OUT = toRem(2);
/** A finger points at nothing: what it tapped last would stay out, with a bar. */
const POINTING = '(any-hover: hover)';
/** From a tile to the edge of the rail, and as far beyond it as the tile comes out. */
const TO_EDGE = toRem(-13.5);

export const Sidebar = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    width: toRem(66),
    height: '100%',
    // The tiles stand in the middle of what is left of this.
    paddingRight: 1,
    backgroundColor: diracColor.Rail,
    color: color.Background.OnContainer,
  },
]);

/** What scrolls between the fixed ends of the rail. */
export const SidebarScroll = style({
  flex: '1 1 0',
  minHeight: 0,
  overflowX: 'hidden',
  overflowY: 'auto',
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

/** How far from a tile the line for a drop beside it is: less in an open folder. */
const lineAway = createVar();

/** What a dragged tile can be dropped on shows where it would go. */
export const DropTarget = style({
  selectors: {
    '&:is([data-drop-above=true], [data-drop-below=true])::after': {
      content: '',
      position: 'absolute',
      left: 0,
      right: 0,
      height: config.borderWidth.B700,
      backgroundColor: color.Success.Main,
    },
    '&[data-drop-above=true]::after': { top: fallbackVar(lineAway, toRem(-8)) },
    '&[data-drop-below=true]::after': { bottom: fallbackVar(lineAway, toRem(-8)) },
    '&[data-drop-child=true]': {
      borderRadius: config.radii.R400,
      outline: `${config.borderWidth.B700} solid ${color.Success.Main}`,
    },
  },
});

export const SidebarItem = style([
  DefaultReset,
  DropTarget,
  {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: TILE,
    transition: 'transform 200ms cubic-bezier(0, 0.8, 0.67, 0.97)',
    selectors: {
      // Taken by the mouse or a finger, it stays in its place, but faint.
      '&[data-drag-source=true]': { opacity: 0.35, cursor: 'not-allowed' },
    },
    '@media': {
      [POINTING]: {
        selectors: {
          '&:hover:not([data-drag-source=true])': { transform: `translateX(${OUT})` },
        },
      },
      // A finger meets the tile over the whole width of the rail, and half
      // of the way to the next one.
      '(pointer: coarse)': {
        '::before': { content: '', position: 'absolute', inset: `${toRem(-4)} ${toRem(-11)}` },
      },
    },
  },
]);

// What a finger came down on gets the rest of its touch, also once it is gone
// from the page. A picture goes as it loads: the tile itself stays.
globalStyle(`${SidebarItem} > *`, {
  '@media': { '(pointer: coarse)': { pointerEvents: 'none' } },
});

/** The bar at the edge of the rail beside a tile pointed at, and a longer one beside the open one. */
export const SidebarItemBar = style({
  display: 'none',
  position: 'absolute',
  top: '50%',
  left: TO_EDGE,
  width: toRem(3),
  height: toRem(16),
  borderRadius: `0 ${toRem(4)} ${toRem(4)} 0`,
  transform: 'translateY(-50%)',
  backgroundColor: 'currentColor',
  transition: 'height 200ms linear',
  '@media': {
    [POINTING]: {
      selectors: {
        // Its tile brings it in from beyond the edge.
        [`${SidebarItem}:hover:not([data-drag-source=true]) > &`]: { display: 'block' },
      },
    },
  },
  selectors: {
    [`${SidebarItem}[data-selected=true] > &`]: {
      display: 'block',
      width: toRem(5),
      height: toRem(24),
    },
  },
});

/** On the upper right corner of its tile. */
export const SidebarItemBadge = style({
  position: 'absolute',
  top: toRem(-6),
  right: toRem(-6),
  zIndex: 1,
  display: 'flex',
  pointerEvents: 'none',
  selectors: {
    // A dot, half as large, stays as near to the corner.
    '&[data-dot=true]': { top: toRem(-2), right: toRem(-2) },
  },
});

const square = (side: number) => ({ width: toRem(side), height: toRem(side) });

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
      // Its letters are smaller than any of the type scale, and spaced as the smallest.
      '&[data-size="200"]': {
        ...square(16),
        letterSpacing: config.letterSpacing.T200,
        lineHeight: config.lineHeight.T200,
        fontSize: toRem(10),
      },
      '&[data-size="300"]': square(34),
      '&[data-size="400"]': square(42),
      '&[data-radii="300"]': { borderRadius: config.radii.R300 },
    },
  },
]);

/** A tile without a picture. Its edge is there for those that give it a color. */
export const SidebarAvatarOutlined = style({
  backgroundColor: diracColor.RailTile,
  border: `${config.borderWidth.B300} solid transparent`,
  selectors: {
    // Of the open tile it stays as it is under the pointer: the later one counts.
    '*:hover > &': { backgroundColor: diracColor.RailTileHover },
    '[data-selected=true] > &': { backgroundColor: diracColor.RailTileSelected },
  },
});

/** Closed, a folder is a tile with its spaces in small, two in a row, and grows with them. */
export const SidebarFolder = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    width: TILE,
    minHeight: TILE,
    outline: `${config.borderWidth.B300} solid ${color.Background.ContainerLine}`,
    backgroundColor: color.Background.Container,
    selectors: {
      '&[data-state=Close]': {
        flexWrap: 'wrap',
        gap: toRem(2),
        padding: config.space.S100,
        borderRadius: config.radii.R400,
      },
      '&[data-state=Open]': {
        flexDirection: 'column',
        alignItems: 'center',
        gap: config.space.S200,
        padding: `${config.space.S100} 0`,
        borderRadius: config.radii.R500,
      },
    },
  },
  DropTarget,
]);
globalStyle(`${SidebarFolder} > ${SidebarItem}`, { vars: { [lineAway]: toRem(-6) } });

/** Along the upper and the lower edge of an open folder: beside it, not in it. */
export const SidebarFolderEdge = style({
  position: 'absolute',
  left: 0,
  right: 0,
  height: toRem(8),
  selectors: {
    '&[data-side=above]': { top: toRem(-4) },
    '&[data-side=below]': { bottom: toRem(-4) },
  },
});
