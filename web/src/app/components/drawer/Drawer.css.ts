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
  left: 'var(--safe-area-left)',
  right: 'var(--safe-area-right)',
  // Down to the screen's edge, under the system's navigation bar, with its
  // content kept clear of it: the sheet, not the page, shows below it.
  bottom: 0,
  paddingBottom: 'var(--safe-area-bottom)',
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

  // Bottom sheet should never exceed the visible viewport; its padding keeps
  // its content above the Android safe-area inset at the bottom.
  maxHeight: `calc(100dvh - ${config.space.S700} - var(--safe-area-top))`,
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
  paddingBottom: config.space.S200,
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

globalStyle(`${DrawerBody} .${MessageQuickReaction}`, {
  width: toRem(32),
  minWidth: toRem(32),
  height: toRem(32),
  minHeight: toRem(32),
  padding: 0,
});
