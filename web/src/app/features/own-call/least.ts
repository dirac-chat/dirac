import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import type { Least } from '../call/build/types';
import { PEOPLE } from './ownCall.css';

/** Of the call that is shown: what `Room.tsx` leaves it above its chat. */
const leastAtom = atom<Least | undefined>(undefined);

export const useLeast = () => useAtomValue(leastAtom);

/**
 * How high a call's view has to be for the parts of it that the second ref is put on, each with the
 * space around it. The first is for the view. `people` says that there are some besides, who can
 * be left out.
 */
export const useParts = (people: boolean) => {
  const [view, setView] = useState<HTMLElement | null>(null);
  const [height, setHeight] = useState(0);
  const parts = useRef(new Set<HTMLElement>());
  const part = useCallback((element: HTMLElement | null) => {
    if (!element) return undefined;
    const all = parts.current;
    const measure = () =>
      setHeight(
        Array.from(all).reduce((sum, one) => sum + Math.ceil(one.getBoundingClientRect().height), 0)
      );
    all.add(element);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      all.delete(element);
      measure();
    };
  }, []);
  const tell = useSetAtom(leastAtom);
  useLayoutEffect(() => {
    if (!view) return undefined;
    tell({ view, height, people: people ? PEOPLE : 0 });
    return () => tell(undefined);
  }, [view, height, people, tell]);
  return [setView, part] as const;
};
