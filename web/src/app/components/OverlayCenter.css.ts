import { style } from '@vanilla-extract/css';

// An overlay fills the whole screen, also under the system bars and the
// display cutout, so that its backdrop does: what it centers keeps clear of
// them. A dialog taller than what is left (a short screen, or the keyboard
// open) is scrolled from its top, where its title and its way out are.
export const OverlayCenterSafe = style({
  boxSizing: 'border-box',
  paddingTop: 'var(--safe-area-top)',
  paddingRight: 'var(--safe-area-right)',
  paddingBottom: 'var(--safe-area-bottom)',
  paddingLeft: 'var(--safe-area-left)',
  overflowY: 'auto',
  '@supports': {
    '(align-items: safe center)': {
      alignItems: 'safe center',
    },
  },
});
