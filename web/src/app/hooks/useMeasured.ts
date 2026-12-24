import { RefCallback, useEffect, useState } from 'react';

/**
 * What `measure` finds of an element, again whenever the size of it or of what
 * stands directly in it changes; `undefined` before. `measure` has to keep its
 * identity across renders, and to find the same whatever is shown for it.
 */
export const useMeasured = <T extends HTMLElement, R>(
  measure: (element: T) => R,
  same: (one: R, other: R) => boolean = Object.is
): [found: R | undefined, ref: RefCallback<T>] => {
  const [element, setElement] = useState<T | null>(null);
  const [state, setState] = useState<{ by: typeof measure; found: R }>();
  useEffect(() => {
    if (!element) return undefined;
    const observer = new ResizeObserver(() => {
      const found = measure(element);
      setState((last) =>
        last?.by === measure && same(last.found, found) ? last : { by: measure, found }
      );
    });
    observer.observe(element);
    Array.from(element.children).forEach((child) => observer.observe(child));
    return () => observer.disconnect();
  }, [element, measure, same]);
  return [state?.by === measure ? state.found : undefined, setElement];
};
