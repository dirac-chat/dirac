import { keyframes, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';

const nudge = keyframes({ '0%': { transform: `translateX(${toRem(2)})` } });

/**
 * Under the picture of an account, whose head grows by it
 * (`AccountRail.css.ts`). It asks for attention for the first twelve seconds.
 */
export const UnverifiedTab = style({
  animation: `${nudge} 400ms 30 alternate`,
});

/** This device cannot read the account's messages: a red tile. */
export const UnverifiedAvatar = style({
  backgroundColor: color.Critical.Container,
  borderColor: color.Critical.ContainerLine,
});
