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
      'body[data-image-hover-fit="contain-to-cover"] &': {
        objectFit: 'contain',
        objectPosition: 'center',
      },
      'body[data-image-hover-fit="contain-to-cover"] &:hover': {
        objectFit: 'cover',
        objectPosition: 'top',
      },
      'body[data-image-hover-fit="contain-to-cover"] &:focus-visible': {
        objectFit: 'cover',
        objectPosition: 'top',
      },
      'body[data-image-hover-fit="cover-to-contain"] &:hover': {
        objectFit: 'contain',
        objectPosition: 'center',
      },
      'body[data-image-hover-fit="cover-to-contain"] &:focus-visible': {
        objectFit: 'contain',
        objectPosition: 'center',
      },
      'body:not([data-image-hover-fit]) &:hover': {
        objectFit: 'contain',
        objectPosition: 'center',
      },
      'body:not([data-image-hover-fit]) &:focus-visible': {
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
