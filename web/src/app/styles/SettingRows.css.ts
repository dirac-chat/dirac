import { style } from '@vanilla-extract/css';
import { config } from 'folds';

/**
 * A row of a settings section. The rows of one section join into one card,
 * divided by hairlines: each row after the first takes back the section's
 * gap and draws a line in a faint mix of the text color, which reads on the
 * card in both themes.
 */
export const SettingRow = style({
  padding: config.space.S300,
  selectors: {
    '& + &': {
      marginTop: `calc(-1 * ${config.space.S100})`,
      borderTopWidth: config.borderWidth.B300,
      borderTopStyle: 'solid',
      borderTopColor: 'color-mix(in srgb, currentColor 9%, transparent)',
    },
  },
});
