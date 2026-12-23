import { createVar, style, styleVariants } from '@vanilla-extract/css';
import { config } from 'folds';

const radius = createVar();

export const radii = styleVariants({
  '0': { vars: { [radius]: config.radii.R0 } },
  '400': { vars: { [radius]: config.radii.R400 } },
  '500': { vars: { [radius]: config.radii.R500 } },
});

// Cards directly after one another are one run: only its outer corners are round.
// The browser suites find a card by this name.
export const SequenceCard = style({
  selectors: {
    '&:not(& + &)': { borderTopLeftRadius: radius, borderTopRightRadius: radius },
    '&:not(:has(+ &))': { borderBottomLeftRadius: radius, borderBottomRightRadius: radius },
    'button&': { cursor: 'pointer' },
  },
});
