import { style } from '@vanilla-extract/css';
import { color } from 'folds';

/** Under the picture of an account, whose head grows by it (`AccountRail.css.ts`). */
export const UnverifiedTab = style({
  color: color.Critical.Main,
});

/** This device cannot read the account's messages: a red tile. */
export const UnverifiedAvatar = style({
  selectors: {
    '&&': {
      backgroundColor: color.Critical.Container,
      borderColor: color.Critical.ContainerLine,
    },
    '*:hover > &&': {
      backgroundColor: color.Critical.ContainerHover,
    },
  },
});
