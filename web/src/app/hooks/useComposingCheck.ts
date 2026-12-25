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
  // Read when a key comes, never subscribed to: Firefox tells a composition's
  // end once the text is in its field and before the `input` that brings it to
  // React. Whatever renders in between puts the field's text back as it was.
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
