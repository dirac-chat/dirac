import { globalStyle, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { diracColor } from '../../../../colors.css';

// The tools at the top of the rail: fixed, small and quiet, so the accounts
// under them stay what the eye lands on.
export const Tools = style({
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S100,
  // More room over the first tool than a filled tile would need: its tile is
  // unfilled until hovered, so the glyph alone has to keep clear of the edge.
  padding: `${config.space.S300} 0 ${config.space.S100}`,
});

export const Line = style({
  flexShrink: 0,
  width: toRem(24),
  height: 1,
  margin: `${toRem(2)} auto 0`,
  backgroundColor: diracColor.RailGroupLine,
});

// A tool's tile: smaller than an account's picture and without its fill
// until hovered or open. On a touch screen its target is still 64 x 44 px
// (Sidebar.css.ts, SidebarItemTouchTarget, around the 42 x 36 px item).
export const Tile = style({
  selectors: {
    '&&': {
      width: toRem(36),
      height: toRem(36),
    },
  },
});

export const Quiet = style({
  selectors: {
    '&&': {
      backgroundColor: 'transparent',
      borderColor: 'transparent',
    },
    '*:hover > &&': {
      backgroundColor: diracColor.RailTileHover,
    },
    '[data-selected=true] > &&': {
      backgroundColor: diracColor.RailTileSelected,
    },
  },
});

globalStyle(`${Quiet} > svg`, {
  opacity: 0.72,
});
