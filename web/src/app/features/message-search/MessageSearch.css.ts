import { globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';

const page = 'message-search';
/** So narrow only for its letters: a phone with much larger ones than usual. */
const squeezed = `${page} (max-width: 17rem)`;

export const Page = style({ containerType: 'inline-size', containerName: page });

/** Its button goes below the words where it would leave them no room. */
export const Field = style({
  '@container': {
    [squeezed]: {
      height: 'auto',
      paddingTop: config.space.S200,
      paddingBottom: config.space.S200,
      rowGap: config.space.S200,
    },
  },
});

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
