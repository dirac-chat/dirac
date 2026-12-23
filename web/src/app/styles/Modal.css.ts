import { style } from '@vanilla-extract/css';

/** A frame that grows with the window beyond the modal's own largest size. */
export const ModalWide = style({
  minWidth: '85vw',
  minHeight: '90vh',
});

/** All of the window. What it shows keeps clear of the system bars and the cutout. */
export const ModalFullScreen = style({
  maxWidth: 'none',
  maxHeight: 'none',
  borderRadius: 0,
  padding:
    'var(--safe-area-top) var(--safe-area-right) var(--safe-area-bottom) var(--safe-area-left)',
});
