import { style } from '@vanilla-extract/css';
import { toRem } from 'folds';
import { diracColor } from '../../../colors.css';

/** Something in it is for the user. */
export const Highlight = style({
  selectors: {
    '&&': {
      backgroundColor: diracColor.MentionCount,
      color: diracColor.OnMentionCount,
    },
  },
});

/** As wide as a count of one digit, so that a dot stands under the counts. */
export const Center = style({
  display: 'flex',
  flexShrink: 0,
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: toRem(16),
});
