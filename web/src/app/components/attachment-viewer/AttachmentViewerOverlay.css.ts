import { style } from '@vanilla-extract/css';

// The folds Overlay and the vaul drawers both sit at z-index 9999, and the
// drawers portal later in the DOM — so an attachment viewer opened from inside
// a drawer (e.g. tapping the avatar in a profile drawer) would render *behind*
// it. Lift the viewer one band above the drawer so it covers it; dismissing the
// viewer (tap, Esc, or the Android back gesture) reveals the drawer underneath.
export const AttachmentViewerOverlayRoot = style({
  zIndex: '10000 !important',
});

/** The frame in a window that got narrow since it opened: all of it. */
export const Whole = style({ selectors: { '&&': { border: 0 } } });
