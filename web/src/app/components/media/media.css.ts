import { style } from '@vanilla-extract/css';
import { DefaultReset } from 'folds';

const filling = style([DefaultReset, { width: '100%', height: '100%', objectFit: 'contain' }]);

/** What is cut off is the lower part: faces and headings are above. */
const cut = { objectFit: 'cover', objectPosition: 'top' } as const;
const whole = { objectFit: 'contain', objectPosition: 'center' } as const;

/** A setting of the timeline, as `ImageHoverFitFeature` leaves it on the page. */
const fit = (of: 'cover' | 'contain') => `body[data-timeline-image-fit=${of}]`;
const swaps = '[data-timeline-image-hover=true]';

/**
 * A picture that fills its box: whole or cut to it, and the other way while it
 * has the pointer or the focus of the keyboard, as the settings have it.
 */
export const Image = style([
  filling,
  {
    selectors: {
      [`${fit('cover')} &`]: cut,
      [`${fit('cover')}${swaps} &:is(:hover, :focus-visible)`]: whole,
      [`${fit('contain')}${swaps} &:is(:hover, :focus-visible)`]: cut,
    },
  },
]);

/** A picture that opens. */
export const Opens = style({ cursor: 'pointer' });

export const Video = filling;
