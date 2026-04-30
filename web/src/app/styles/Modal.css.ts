import { style } from '@vanilla-extract/css';

export const ModalWide = style({
  minWidth: '85vw',
  minHeight: '90vh',
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      width: '100vw',
      maxWidth: '100vw',
      minWidth: '100vw',
    },
  },
});
