import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Person = style({
  selectors: {
    // As specific as the row's own rule for what stands before its words.
    '&[data-ui-before=true]': { paddingLeft: config.space.S200, paddingRight: config.space.S200 },
  },
});
