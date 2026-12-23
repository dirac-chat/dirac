import { useCallback, useState } from 'react';

/**
 * The chosen row of a list of `size` rows, moved by the arrow keys and round
 * at both ends. A list that got shorter may leave it past the end until the
 * next step, which leads back into the list.
 */
export const useListFocusIndex = (size: number, initialIndex: number) => {
  const [index, setIndex] = useState(initialIndex);

  const next = useCallback(() => setIndex((at) => (at + 1 < size ? at + 1 : 0)), [size]);
  const previous = useCallback(
    // The row before, from the first one the last; 0 while there are no rows.
    () => setIndex((at) => Math.max(Math.min(at || size, size) - 1, 0)),
    [size]
  );
  const reset = useCallback(() => setIndex(initialIndex), [initialIndex]);

  return { index, next, previous, reset };
};
