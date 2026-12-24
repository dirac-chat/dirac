/**
 * Stands where a text for the user is still to be written: `place` is its name
 * in the list for whoever writes it, and `parts` is what the text may use.
 * `unwritten.test.ts` fails as long as one is left.
 */
export const unwritten = (place: string, ...parts: Array<string | number>): string =>
  `[[${[place, ...parts].join(' | ')}]]`;
