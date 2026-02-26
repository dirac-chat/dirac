import { style } from '@vanilla-extract/css';
import { DefaultReset } from 'folds';

export const Image = style([
  DefaultReset,
  {
    objectFit: 'cover',
    objectPosition: 'top',
    width: '100%',
    height: '100%',
    selectors: {
      '&:hover': {
        objectFit: 'contain',
        objectPosition: 'center',
      },
      '&:focus-visible': {
        objectFit: 'contain',
        objectPosition: 'center',
      },
    },
  },
]);

export const Video = style([
  DefaultReset,
  {
    objectFit: 'contain',
    width: '100%',
    height: '100%',
  },
]);
