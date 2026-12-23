import { style } from '@vanilla-extract/css';
import { DefaultReset } from 'folds';

/**
 * A picture that fills its box: whole or cut to it, and the other way under the
 * pointer, as the settings have it (`ImageHoverFitFeature`).
 */
export const Image = style([
  DefaultReset,
  {
    width: '100%',
    height: '100%',
    objectFit: 'contain',
    selectors: {
      'body[data-timeline-image-fit=cover] &': { objectFit: 'cover' },
    },
    '@media': {
      '(any-hover: hover)': {
        selectors: {
          'body[data-timeline-image-fit=contain][data-timeline-image-hover=true] &:hover': {
            objectFit: 'cover',
          },
          'body[data-timeline-image-fit=cover][data-timeline-image-hover=true] &:hover': {
            objectFit: 'contain',
          },
        },
      },
    },
  },
]);

export const Video = style([
  DefaultReset,
  {
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'contain',
  },
]);
