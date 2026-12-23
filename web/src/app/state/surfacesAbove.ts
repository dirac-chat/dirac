import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { typingRest, whenTypingRests } from '../utils/typingRest';

/** A prompt that opens by itself waits until nobody has typed for so long. */
const PROMPT_REST_MS = 3000;
/** It is not put off for longer than this. */
const PROMPT_LIMIT_MS = 60_000;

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
 * would lie under it, unseen, and take its presses. It waits, too, until the
 * user has not typed for a while: a dialog takes the focus as it opens, and
 * what is typed on would be lost. A prompt that shows already stays.
 */
export const usePromptTurn = (wants: boolean): boolean => {
  const taken = useAtomValue(surfacesAboveAtom) > 0;
  const shows = useRef(false);
  const [waited, setWaited] = useState(false);
  shows.current =
    wants && (shows.current || (!taken && (waited || typingRest() >= PROMPT_REST_MS)));
  const waits = wants && !taken && !shows.current;
  useEffect(() => {
    setWaited(false);
    if (!waits) return undefined;
    return whenTypingRests(PROMPT_REST_MS, () => setWaited(true), PROMPT_LIMIT_MS);
  }, [waits]);
  return shows.current;
};
