import type { useKeyboardHeight } from '../../../hooks/useKeyboardHeight';

/** What stays in sight over the box while one looks for an emoji by its name. */
const SEEN_OVER_BOX = 80;
const LEAST_HEIGHT = 160;

/** The height of a board that stands in the keyboard's place, or over it while it is searched. */
export const inlineBoardHeight = (
  { keyboardHeight, lastKeyboardHeight, viewportHeight }: ReturnType<typeof useKeyboardHeight>,
  isSearched: boolean,
  boxHeight: number
): number => {
  if (keyboardHeight === 0) return lastKeyboardHeight;
  if (!isSearched) return 0;
  return Math.max(LEAST_HEIGHT, viewportHeight - boxHeight - SEEN_OVER_BOX);
};
