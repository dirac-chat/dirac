/**
 * More accents on one letter than any language has (Unicode's own limit is
 * 30, too). The browser sorts them, and takes seconds for a text that is
 * nothing but accents.
 */
const ENDLESS_ACCENTS = /(\p{M}{30})\p{M}+/gu;
/** With the two signs that become accents where letters are read in their plain form. */
const ENDLESS_WIDE_ACCENTS = /([\p{M}\uFF9E\uFF9F]{30})[\p{M}\uFF9E\uFF9F]+/gu;

/** A text without the accents beyond the thirtieth in a row. */
const fewAccents = (text: string, wide = false): string =>
  text.length > 30 ? text.replace(wide ? ENDLESS_WIDE_ACCENTS : ENDLESS_ACCENTS, '$1') : text;

/** `text.normalize(form)` for a text from anywhere, in a time that its length explains. */
export const normalForm = (text: string, form: 'NFC' | 'NFD' | 'NFKC' | 'NFKD'): string =>
  fewAccents(text, form.startsWith('NFK')).normalize(form);

/** The order of two names from anywhere, as `localeCompare` has it. */
export const compareNames = (one: string, other: string): number =>
  fewAccents(one).localeCompare(fewAccents(other));
