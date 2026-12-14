import { globalStyle, style } from '@vanilla-extract/css';
import { color } from 'folds';
import { MOBILE_NAV_PEEK_PX } from '../../state/mobileNav';
import { diracColor } from '../../../colors.css';

/**
 * Mobile layered layout styles.
 *
 * Architecture:
 *   mobileLayoutRoot (relative, overflow hidden, fills parent)
 *     mobileNavLayer (absolute, z-0, always rendered behind content; stops
 *                     MOBILE_NAV_PEEK_PX short of the right edge)
 *     mobileContentLayer (absolute, z-1, slides right via translateX, leaving
 *                         a MOBILE_NAV_PEEK_PX sliver of itself on screen)
 *       mobileContentOverlay (absolute, z-2, scrim for tap-to-close; fades
 *                             with drag progress while swiping)
 */

export const mobileLayoutRoot = style({
  position: 'relative',
  width: '100%',
  height: '100%',
  // Clipped, not merely hidden: the content layer slid aside reaches far past
  // the right edge, and a hidden overflow can still be scrolled by focus or
  // by scrolling an element into view, which moved the whole panel sideways.
  overflow: 'hidden',
  '@supports': {
    '(overflow: clip)': {
      overflow: 'clip',
    },
  },
  display: 'flex',
  flexGrow: 1,
});

/*
 * The phone's layers reach under the system bars and the display cutout
 * (Android draws the app edge to edge), each padding its own content clear of
 * them: the strip above and below the rail is the rail's color, the list's
 * is the list's, and the page's is the page's, sliding with it. The root
 * element keeps its own insets everywhere else.
 */
globalStyle(`:root body > #root:has(${mobileLayoutRoot})`, {
  vars: {
    '--root-inset-top': '0px',
    '--root-inset-right': '0px',
    '--root-inset-bottom': '0px',
    '--root-inset-left': '0px',
  },
});

export const mobileRail = style({
  paddingTop: 'var(--safe-area-top)',
  paddingBottom: 'var(--safe-area-bottom)',
  paddingLeft: 'var(--safe-area-left)',
  backgroundColor: diracColor.Rail,
});

export const mobileNavLayer = style({
  position: 'absolute',
  top: 0,
  left: 0,
  bottom: 0,
  right: MOBILE_NAV_PEEK_PX,
  zIndex: 0,
  display: 'flex',
  flexDirection: 'row',
  backgroundColor: color.Background.Container,
});

export const mobileContentLayer = style({
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: 1,
  willChange: 'transform',
  display: 'flex',
  flexDirection: 'column',
  backgroundColor: color.Surface.Container,
  boxShadow: '-4px 0 16px rgba(0, 0, 0, 0.15)',
  padding:
    'var(--safe-area-top) var(--safe-area-right) var(--safe-area-bottom) var(--safe-area-left)',
});

/**
 * Portal target for the page-level nav (channel list).
 * Fills the remaining space next to the SidebarNav in the nav layer.
 */
export const mobilePageNavPortal = style({
  paddingTop: 'var(--safe-area-top)',
  paddingBottom: 'var(--safe-area-bottom)',
  display: 'flex',
  flexDirection: 'column',
  flexGrow: 1,
  flexShrink: 1,
  minWidth: 0,
  height: '100%',
  overflow: 'hidden',
});

/**
 * Wrapper around portaled page nav content.
 * Forces PageNav (which has fixed width like 256px for desktop) to fill
 * the available space on mobile instead.
 */
export const mobileNavWrapper = style({
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
  height: '100%',
  overflow: 'hidden',
});

/**
 * Override fixed-width PageNav styles inside the wrapper.
 * Uses !important to reliably beat the PageNav recipe class and Box shrink class
 * regardless of CSS source order in the bundle.
 */
globalStyle(`${mobileNavWrapper} > *`, {
  width: '100% !important' as unknown as string,
  maxWidth: 'none',
  flexGrow: '1 !important' as unknown as string,
  flexShrink: '1 !important' as unknown as string,
} as any);

export const mobileContentOverlay = style({
  width: '100%',
  height: '100%',
  appearance: 'none',
  padding: 0,
  border: 0,
  borderRadius: 0,
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: 2,
  backgroundColor: 'rgba(0, 0, 0, 0.4)',
  opacity: 0,
  pointerEvents: 'none',
  transition: 'opacity 0.3s ease',
  selectors: {
    '&[data-visible="true"]': {
      opacity: 1,
      pointerEvents: 'auto',
    },
  },
});
