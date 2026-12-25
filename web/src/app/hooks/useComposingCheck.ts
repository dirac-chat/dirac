import { useCallback, useEffect } from 'react';
import { atom, useStore } from 'jotai';

/** When an input method last finished a word, on the clock of the events. */
const lastWordAtom = atom<number | undefined>(undefined);

/** Notes when input methods finish their words, anywhere in the app. Once, in the app itself. */
export const useCompositionEndTracking = (): void => {
  const store = useStore();
  useEffect(() => {
    const note = (evt: CompositionEvent) => store.set(lastWordAtom, evt.timeStamp);
    // Before anything that could keep the event to itself.
    window.addEventListener('compositionend', note, true);
    return () => window.removeEventListener('compositionend', note, true);
  }, [store]);
};

type Press = {
  timeStamp: number;
  keyCode: number;
  nativeEvent: { isComposing?: boolean };
};

/**
 * Whether a press belongs to an input method: while it composes, and in Safari
 * for the Enter that ended the word, which comes after it, with the key code of
 * composing. When the last word ended is read as a press comes. Who draws
 * anything at the end of a word loses text in Firefox: it has not told of its
 * input by then, and the fields of the page are put back as they were.
 */
export const useComposingCheck = ({ compositionEndThreshold = 500 } = {}): ((
  evt: Press
) => boolean) => {
  const store = useStore();
  return useCallback(
    ({ timeStamp, keyCode, nativeEvent }) => {
      if (nativeEvent.isComposing) return true;
      const ended = store.get(lastWordAtom);
      return keyCode === 229 && ended !== undefined && timeStamp - ended < compositionEndThreshold;
    },
    [store, compositionEndThreshold]
  );
};
