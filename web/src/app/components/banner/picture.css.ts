import { style } from '@vanilla-extract/css';

const fill = { position: 'absolute', inset: 0, width: '100%', height: '100%' } as const;

export const Banner = style({
  ...fill,
  pointerEvents: 'none',
  opacity: 0,
  selectors: { '&[data-drawn=true]': { opacity: 1 } },
  '@media': {
    '(prefers-reduced-motion: no-preference)': { transition: 'opacity 150ms ease-out' },
  },
});

export const Picture = style({
  ...fill,
  maxWidth: 'none',
  objectFit: 'cover',
  // Not `visibility`: some browsers decode nothing of what is hidden so.
  selectors: { '&[data-ready=false]': { opacity: 0 } },
});
