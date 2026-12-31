import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const DownloadToasts = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  padding: `${config.space.S200} ${config.space.S300} 0`,
});

/** Above what stands in the place of a message box. */
export const ToastsAlone = style([DownloadToasts, { padding: `0 0 ${config.space.S200}` }]);

export const ReadToasts = style([
  DownloadToasts,
  {
    position: 'fixed',
    insetInline: 0,
    bottom: `calc(var(--safe-area-bottom) + ${config.space.S300})`,
    maxWidth: toRem(480),
    marginInline: 'auto',
    zIndex: config.zIndex.Max,
  },
]);

export const ReadAnnouncement = style({
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});

export const DownloadToast = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  padding: config.space.S200,
  borderRadius: config.radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});

export const DownloadToastRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
});

export const DownloadToastText = style({
  flexGrow: 1,
  minWidth: 0,
  overflowWrap: 'anywhere',
  // Hundreds of names never push Dismiss out of the window.
  maxHeight: '30vh',
  overflowY: 'auto',
});

const indeterminateSlide = keyframes({
  from: { transform: 'translateX(-100%)' },
  to: { transform: 'translateX(400%)' },
});

export const DownloadProgressTrack = style({
  position: 'relative',
  overflow: 'hidden',
  height: toRem(4),
  borderRadius: config.radii.Pill,
  backgroundColor: color.SurfaceVariant.ContainerActive,
});

export const DownloadProgressFill = style({
  position: 'absolute',
  insetBlock: 0,
  insetInlineStart: 0,
  borderRadius: config.radii.Pill,
  backgroundColor: color.Primary.Main,
  transition: 'width 120ms linear',
});

export const DownloadProgressIndeterminate = style({
  width: '25%',
  animationName: indeterminateSlide,
  animationDuration: '1100ms',
  animationTimingFunction: 'ease-in-out',
  animationIterationCount: 'infinite',
});

export const DownloadProgressDone = style({
  backgroundColor: color.Success.Main,
});

export const DownloadProgressError = style({
  backgroundColor: color.Critical.Main,
});
