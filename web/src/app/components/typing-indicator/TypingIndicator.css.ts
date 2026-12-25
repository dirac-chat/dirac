import { keyframes, style, styleVariants } from '@vanilla-extract/css';
import { toRem } from 'folds';

const hop = keyframes({
  to: { transform: 'translateY(-15%)', opacity: 0.4 },
});

/** The way up; the way back takes as long. */
const HOP_MS = 600;

export const Dots = styleVariants({
  '300': { gap: toRem(1), vars: { '--dot': toRem(4) } },
  '400': { gap: toRem(2), vars: { '--dot': toRem(8) } },
});

export const Row = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
});

/** In the color of the text it stands in. */
export const Dot = style({
  width: 'var(--dot)',
  height: 'var(--dot)',
  borderRadius: '50%',
  backgroundColor: 'currentColor',
  transform: 'translateY(15%)',
});

/** One after the other. */
export const Moving = [0, 1, 2].map((turn) =>
  style({
    animation: `${hop} ${HOP_MS}ms ease ${turn * 200}ms infinite alternate`,
  })
);
