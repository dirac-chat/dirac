import { globalStyle, style } from '@vanilla-extract/css';

/**
 * A search field whose placeholder (a space's name, a filter's) may be
 * longer than the field: it ends in an ellipsis instead of being cut
 * mid-letter. Typed text still scrolls as in any field. Browsers differ on
 * which of the field and its placeholder they read this from, so both have it.
 */
export const SearchFieldText = style({});

const ellipsis = {
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
} as const;

globalStyle(`input${SearchFieldText}, ${SearchFieldText} input`, ellipsis);
globalStyle(
  `input${SearchFieldText}::placeholder, ${SearchFieldText} input::placeholder`,
  ellipsis
);

/**
 * A field whose placeholder is drawn by an element over it, because browsers
 * stop ending a field's own placeholder in an ellipsis while the field has
 * focus. The attribute stays for assistive technology; its text is not painted.
 */
export const DrawnPlaceholder = style({});
globalStyle(`input${DrawnPlaceholder}::placeholder`, { color: 'transparent' });
