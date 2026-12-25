/** The class of the page while its text is larger than usual, for what may then take more lines. */
export const LARGE_TEXT = 'large-text';

/** How many px on the screen one is that a layout counts in: the text size can be another. */
export const textScale = (): number =>
  parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;
