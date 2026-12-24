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

  // Vaul slides it up and down for everybody.
  '@media': { '(prefers-reduced-motion: reduce)': { animation: 'none !important' } },
});

// Tauri's style policy blocks Vaul's runtime stylesheet in the native app.
export const DrawerHandle = style({
  alignSelf: 'center',
  flexShrink: 0,
  marginTop: config.space.S300,
  marginBottom: config.space.S200,
  width: 32,
  height: 5,
  borderRadius: config.radii.Pill,
  backgroundColor: `${color.Surface.ContainerLine} !important`,
  opacity: '0.9 !important',
});

// Lies over what begins at the sheet's upper edge, and shows on any color.
export const DrawerHandleOver = style([
  DrawerHandle,
  {
    // Vaul's own style sheet places it otherwise.
    position: 'absolute !important' as 'absolute',
    zIndex: 1,
    top: toRem(8),
    margin: 0,
    backgroundColor: 'white !important',
    boxShadow: '0 0 0 1px rgb(0 0 0 / 35%)',
  },
]);

export const DrawerBody = style({
  flexGrow: 1,
  minHeight: 0,
  overflowY: 'auto',
  overflowX: 'hidden',
  WebkitOverflowScrolling: 'touch',
  overscrollBehavior: 'contain',
  paddingBottom: config.space.S200,
});

export const DrawerBodyToTheTop = style([
  DrawerBody,
  { borderTopLeftRadius: config.radii.R500, borderTopRightRadius: config.radii.R500 },
]);

// Children passed into the drawer (folds Menu surfaces, etc.) should stretch
// to the full sheet width, mirroring the old MobileActionMenu behavior.
globalStyle(`${DrawerBody} > *`, {
  width: '100% !important',
  // With large letters the least width of a menu is more than a phone has.
  minWidth: '0 !important',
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
