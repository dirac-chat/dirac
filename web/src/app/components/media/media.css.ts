import { style } from '@vanilla-extract/css';
import { DefaultReset } from 'folds';

export const Image = style([
  DefaultReset,
  {
    objectFit: 'contain',
    objectPosition: 'center',
    width: '100%',
    height: '100%',
    selectors: {
      'body[data-timeline-image-fit="cover"] &': {
        objectFit: 'cover',
        objectPosition: 'top',
      },
      'body[data-timeline-image-hover="true"][data-timeline-image-fit="cover"] &:hover': {
        objectFit: 'contain',
        objectPosition: 'center',
      },
      'body[data-timeline-image-hover="true"][data-timeline-image-fit="cover"] &:focus-visible': {
        objectFit: 'contain',
        objectPosition: 'center',
      },
      'body[data-timeline-image-hover="true"][data-timeline-image-fit="contain"] &:hover': {
        objectFit: 'cover',
        objectPosition: 'top',
      },
      'body[data-timeline-image-hover="true"][data-timeline-image-fit="contain"] &:focus-visible':
        {
          objectFit: 'cover',
          objectPosition: 'top',
        },
    },
  },
]);

export const ClickableImage = style({
  cursor: 'pointer',
});

export const Video = style([
  DefaultReset,
  {
    objectFit: 'contain',
    width: '100%',
    height: '100%',
  },
]);
