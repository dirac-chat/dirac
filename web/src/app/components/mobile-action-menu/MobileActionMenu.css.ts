import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

import { MessageQuickReaction } from '../../features/room/message/styles.css';

const enter = keyframes({
  from: {
    opacity: 0,
    transform: 'scale(0.96)',
  },
  to: {
    opacity: 1,
    transform: 'scale(1)',
  },
});

export const MobileActionMenuLayout = style({
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: `max(${config.space.S500}, env(safe-area-inset-top, 0px)) ${config.space.S200} max(${config.space.S500}, env(safe-area-inset-bottom, 0px))`,
  pointerEvents: 'none',
});

export const MobileActionMenuSurface = style({
  width: `min(${toRem(480)}, calc(100vw - ${config.space.S400}))`,
  maxHeight: `calc(100dvh - ${config.space.S1000} - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))`,
  overflow: 'hidden',
  borderRadius: config.radii.R500,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  boxShadow: `0 ${toRem(18)} ${toRem(48)} rgb(0 0 0 / 28%)`,
  animation: `${enter} 120ms ease-out`,
  pointerEvents: 'auto',
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      width: '100vw',
      maxWidth: '100vw',
    },
  },
});

globalStyle(`${MobileActionMenuSurface} > *`, {
  width: '100% !important',
  maxWidth: 'none !important',
});

globalStyle(
  `${MobileActionMenuSurface} [data-ui-before], ${MobileActionMenuSurface} [data-ui-after]`,
  {
    minHeight: toRem(48),
  }
);

globalStyle(`${MobileActionMenuSurface} .${MessageQuickReaction}`, {
  width: toRem(32),
  minWidth: toRem(32),
  height: toRem(32),
  minHeight: toRem(32),
  padding: 0,
});
