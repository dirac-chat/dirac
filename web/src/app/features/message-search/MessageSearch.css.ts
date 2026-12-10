import { globalStyle, style } from '@vanilla-extract/css';

/** The search filters, also inside a phone's bottom sheet. */
export const FilterChoices = style({});

// A bottom sheet makes rows with an icon tall, as menu rows; the filters'
// chips keep their own height there.
globalStyle(
  `${FilterChoices}${FilterChoices} [data-ui-before], ${FilterChoices}${FilterChoices} [data-ui-after]`,
  {
    minHeight: 'unset',
  }
);
