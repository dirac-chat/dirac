import { useCallback, useEffect } from 'react';
import { useSetAtom, useStore } from 'jotai';
import { lastCompositionEndAtom } from '../state/lastCompositionEnd';

interface TimeStamped {
  readonly timeStamp: number;
}

export function useCompositionEndTracking(): void {
  const setLastCompositionEnd = useSetAtom(lastCompositionEndAtom);

  const recordCompositionEnd = useCallback(
    (evt: TimeStamped) => {
      setLastCompositionEnd(evt.timeStamp);
    },
    [setLastCompositionEnd]
  );

  useEffect(() => {
    window.addEventListener('compositionend', recordCompositionEnd, { capture: true });
    return () => {
      window.removeEventListener('compositionend', recordCompositionEnd, { capture: true });
    };
  });
}

interface IsComposingLike {
  readonly timeStamp: number;
  readonly keyCode: number;
  readonly nativeEvent: {
    readonly isComposing?: boolean;
  };
}

export function useComposingCheck({
  compositionEndThreshold = 500,
}: { compositionEndThreshold?: number } = {}): (evt: IsComposingLike) => boolean {
  // Read the last composition-end time lazily from the store inside the
  // callback instead of subscribing with useAtomValue. This hook only needs
  // the value at keydown time, and subscribing would re-render the composer on
  // every `compositionend`. On Android that render lands mid-IME-commit (Slate
  // defers its composition flush by ~25ms) and Slate's selection-sync effect
  // resets the DOM selection from the still-stale editor selection — yanking
  // the caret out from under the keyboard and eating the space that ends a
  // word. A non-subscribing read keeps the Safari Enter-fix behavior without
  // that re-render.
  const store = useStore();
  return useCallback(
    (evt: IsComposingLike): boolean => {
      const compositionEnd = store.get(lastCompositionEndAtom);
      return (
        evt.nativeEvent.isComposing ||
        (evt.keyCode === 229 &&
          typeof compositionEnd !== 'undefined' &&
          evt.timeStamp - compositionEnd < compositionEndThreshold)
      );
    },
    [store, compositionEndThreshold]
  );
}
