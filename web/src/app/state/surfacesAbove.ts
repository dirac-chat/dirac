import { useLayoutEffect, useRef } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';

/** How many surfaces shown above every other one are open, such as a verification. */
const surfacesAboveAtom = atom(0);

/** Counts the surface that calls it, while `above`. */
export const useShownAbove = (above: boolean) => {
  const setCount = useSetAtom(surfacesAboveAtom);
  useLayoutEffect(() => {
    if (!above) return undefined;
    setCount((count) => count + 1);
    return () => setCount((count) => count - 1);
  }, [above, setCount]);
};

/**
 * Whether a prompt that opens by itself may show, given that it `wants` to: it
 * waits for the surfaces above every other to close. Opened after one, it
 * would lie under it, unseen, and take its presses. A prompt that shows
 * already stays.
 */
export const usePromptTurn = (wants: boolean): boolean => {
  const taken = useAtomValue(surfacesAboveAtom) > 0;
  const shows = useRef(false);
  shows.current = wants && (shows.current || !taken);
  return shows.current;
};
