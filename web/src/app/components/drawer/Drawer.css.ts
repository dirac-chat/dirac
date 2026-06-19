import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

import { MessageQuickReaction } from '../../features/room/message/styles.css';

// vaul renders Overlay/Content as portaled siblings of <body>. Match the
// folds Overlay stacking context (z-index 9999) so the drawer sits above
// the rest of the app, including other folds overlays/popouts.
const DRAWER_Z_INDEX = 9999;

export const DrawerOverlay = style({
  position: 'fixed',
  inset: 0,
  zIndex: DRAWER_Z_INDEX,
  backgroundColor: 'rgb(0 0 0 / 40%)',
});

export const DrawerContent = style({
  position: 'fixed',
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: DRAWER_Z_INDEX,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'stretch',
  outline: 'none',

  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  borderTopLeftRadius: config.radii.R500,
  borderTopRightRadius: config.radii.R500,
  borderTop: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  boxShadow: `0 ${toRem(-8)} ${toRem(48)} rgb(0 0 0 / 28%)`,

  // Bottom sheet should never exceed the visible viewport, and should sit
  // above the Android safe-area inset at the bottom of the screen.
  maxHeight: `calc(100dvh - ${config.space.S700} - env(safe-area-inset-top, 0px))`,
});

// vaul injects its own geometry for [data-vaul-handle] (32x5px bar, centered,
// with a larger hit area). We only retheme the color and add top/bottom
// spacing so it reads as part of the surface rather than vaul's default light
// gray.
export const DrawerHandle = style({
  flexShrink: 0,
  marginTop: config.space.S300,
  marginBottom: config.space.S200,
  backgroundColor: `${color.Surface.ContainerLine} !important`,
  opacity: '0.9 !important',
  // vaul defaults the grab bar to 32px; that's too small a target on mobile.
  // Widen to ~half the viewport (its hit area scales with it). !important to
  // beat vaul's injected [data-vaul-handle] width rule.
  width: '50vw !important',
  maxWidth: `${toRem(420)} !important`,
  height: `${toRem(6)} !important`,
});

export const DrawerBody = style({
  flexGrow: 1,
  minHeight: 0,
  overflowY: 'auto',
  overflowX: 'hidden',
  WebkitOverflowScrolling: 'touch',
  overscrollBehavior: 'contain',
  // Respect the bottom safe-area inset so the last action isn't clipped by
  // the Android gesture bar / home indicator.
  paddingBottom: `max(${config.space.S200}, env(safe-area-inset-bottom, 0px))`,
});

// Children passed into the drawer (folds Menu surfaces, etc.) should stretch
// to the full sheet width, mirroring the old MobileActionMenu behavior.
globalStyle(`${DrawerBody} > *`, {
  width: '100% !important',
  maxWidth: 'none !important',
  border: 'none !important',
  borderRadius: '0 !important',
  boxShadow: 'none !important',
  backgroundColor: 'transparent !important',
});

globalStyle(`${DrawerBody} [data-ui-before], ${DrawerBody} [data-ui-after]`, {
  minHeight: toRem(48),
});

// folds interactive items apply their highlight via `:hover` (background-color).
// On a touch WebView there is no pointer-out to clear `:hover`, so the last
// tapped item stays highlighted after the finger lifts. Neutralize the hover
// layer on touch devices — press feedback still comes from `:active`, which
// clears on touchend. We gate on BOTH (hover: none) AND (pointer: coarse):
// Samsung devices with an S Pen report (hover: hover) even though the primary
// input is touch, so (hover: none) alone misses them — (pointer: coarse) catches
// them. Scoped to the drawer; desktop/fine-pointer behavior is untouched.
// !important to beat folds' equal-specificity `.x:hover` rule regardless of order.
// `:not(:active)` so the press highlight (folds `:active`) still shows while the
// finger is down; we only strip the *sticky* `:hover` that lingers after release.
globalStyle(`${DrawerContent} *:hover:not(:active)`, {
  '@media': {
    '(hover: none), (pointer: coarse)': {
      backgroundColor: 'transparent !important',
    },
  },
});

globalStyle(`${DrawerBody} .${MessageQuickReaction}`, {
  width: toRem(32),
  minWidth: toRem(32),
  height: toRem(32),
  minHeight: toRem(32),
  padding: 0,
});
