import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color } from 'folds';
import { CallFoot, OverList } from '../../features/call-status/styles.css';
import { MOBILE_NAV_PEEK_PX } from '../../state/mobileNav';
import { diracColor } from '../../../colors.css';
import { lettingRunOn, showingWhatRunsOn } from '../../styles/runningOn';

/**
 * Mobile layered layout styles.
 *
 * Architecture:
 *   mobileLayoutRoot (relative, overflow hidden, fills parent)
 *     mobileNavLayer (absolute, z-0, always rendered behind content; stops
 *                     MOBILE_NAV_PEEK_PX short of the right edge)
 *     mobileContentLayer (absolute, z-1, slides right via translateX, leaving
 *                         a MOBILE_NAV_PEEK_PX sliver of itself on screen)
 *       the page (a header of its own is z-1)
 *       callSlot (the frame of a running call, over the page's call view,
 *                 without a z-index: under the header's shadow and the scrim)
 *       mobileContentOverlay (absolute, z-2, scrim for tap-to-close; fades
 *                             with drag progress while swiping)
 *
 * A layer is a stacking context, so nothing outside the content layer can lie
 * between the page and its scrim: what belongs over the page goes in here.
 * The wide* styles are the same elements side by side (ClientLayout.tsx).
 */

const wideBox = style([DefaultReset, { display: 'flex', minWidth: 0, minHeight: 0 }]);
export const wideLayoutRoot = style([
  wideBox,
  {
    display: 'grid',
    // The rail, the list of the page, the page.
    gridTemplate: 'minmax(0, 1fr) / auto auto minmax(0, 1fr)',
    flexGrow: 1,
  },
]);
/** No box of its own: the rail and the list in it are columns of the window. */
export const wideNav = style({ display: 'contents' });
export const wideRail = style({ gridArea: '1 / 1' });
export const wideList = style([wideBox, { gridArea: '1 / 2' }]);
export const widePage = style([wideBox, { gridArea: '1 / 3' }]);
/** The place of the page and its list, which what stands over the page takes. */
export const PAGE_PLACE = '1 / 2 / 2 / 4';

/** No box of its own: the frame is placed in the layer (or window) around it. */
export const callSlot = style({ display: 'contents' });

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
  selectors: {
    // A call's bar stands between the layers and the window's edge.
    [`&:has(+ ${CallFoot}:not(${OverList}))`]: {
      vars: { '--safe-area-bottom': '0px', '--home-bar': '0px' },
    },
  },
});

/** The bar keeps clear of the system's own in the place of the layers above it. */
globalStyle(`${mobileLayoutRoot} + ${CallFoot}`, {
  paddingRight: 'var(--safe-area-right)',
  paddingBottom: 'var(--safe-area-bottom)',
  paddingLeft: 'var(--safe-area-left)',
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
  selectors: lettingRunOn(),
});

export const mobileNavLayer = style({
  position: 'absolute',
  top: 0,
  left: 0,
  // Clear of a call's bar that lies over it.
  bottom: 'var(--call-foot, 0px)',
  right: MOBILE_NAV_PEEK_PX,
  zIndex: 0,
  display: 'flex',
  flexDirection: 'row',
  backgroundColor: color.Background.Container,
  selectors: {
    [`${mobileLayoutRoot}:has(+ ${OverList}) &`]: { vars: { '--safe-area-bottom': '0px' } },
  },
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
  selectors: lettingRunOn(),
});

/**
 * Portal target for the page-level nav (channel list).
 * Fills the remaining space next to the SidebarNav in the nav layer.
 */
export const mobilePageNavPortal = style({
  paddingTop: 'var(--safe-area-top)',
  paddingBottom: 'var(--safe-area-bottom)',
  selectors: lettingRunOn(),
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
  selectors: showingWhatRunsOn,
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

/*
 * Under what stands over it the page keeps its size, its scroll position and
 * everything in it, unseen: nothing in it is painted or found by a pointer.
 */
globalStyle('[data-covered="true"]', { visibility: 'hidden' });
globalStyle('[data-covered="true"] *', { visibility: 'hidden !important' as 'hidden' });
