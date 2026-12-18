import { globalStyle, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { diracColor } from '../../../../colors.css';

// The tools at the top of the rail: fixed and quiet, so the accounts under
// them stay what the eye lands on. The top padding puts the first tile's
// center on the header's beside it.
export const Tools = style({
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S100,
  padding: `${toRem(6)} 0 ${config.space.S100}`,
});

export const Line = style({
  flexShrink: 0,
  width: toRem(24),
  height: 1,
  margin: `${toRem(2)} auto 0`,
  backgroundColor: diracColor.RailGroupLine,
});

// A tool's tile is the rail's own, without its fill until hovered or open.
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
