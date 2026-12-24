import { RefCallback, useEffect, useState } from 'react';

/**
 * Whether an element is narrower than what stands in it needs. `needs` tells
 * how wide that is, the same whether it is cut at the moment or not, and has
 * to keep its identity across renders.
 */
export const useLacksRoom = <T extends HTMLElement>(
  needs: (element: T) => number
): [lacks: boolean, ref: RefCallback<T>] => {
  const [element, setElement] = useState<T | null>(null);
  const [lacks, setLacks] = useState(false);
  useEffect(() => {
    if (!element) return undefined;
    const observer = new ResizeObserver(() => setLacks(needs(element) > element.clientWidth));
    observer.observe(element);
    Array.from(element.children).forEach((child) => observer.observe(child));
    return () => observer.disconnect();
  }, [element, needs]);
  return [lacks, setElement];
};
