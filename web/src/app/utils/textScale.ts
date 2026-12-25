/** How many px on the screen one is that a layout counts in: the text size can be another. */
export const textScale = (): number =>
  parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;
