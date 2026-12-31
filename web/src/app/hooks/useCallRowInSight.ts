import { useLayoutEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { callRowAtom } from '../state/callEmbed';

/** A room that opens has the row this soon. */
const ROW_MS = 400;
const SLIDE_MS = 100;

/** Whether the page is aside for the list of rooms, or on its way back from it. */
const isAside = (row: HTMLElement): boolean => {
  const page = row.closest('[data-testid="client-content"]')?.getBoundingClientRect();
  return !!page && Math.abs(page.left) > 1;
};

/**
 * Whether the running call's own row of buttons, or what stands in its place, has its room in the
 * layout: measured, whatever else is there that pushes it out. What floats over it for a moment
 * (a menu, a sheet, a dialog, a list of suggestions) changes nothing. Only while `watched`;
 * otherwise true.
 */
export const useCallRowInSight = (watched: boolean): boolean => {
  const row = useAtomValue(callRowAtom);
  const [seen, setSeen] = useState(true);
  useLayoutEffect(() => {
    if (!watched) {
      setSeen(true);
      return undefined;
    }
    if (!row) {
      const late = window.setTimeout(() => setSeen(false), ROW_MS);
      return () => window.clearTimeout(late);
    }
    let again: number | undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        window.clearTimeout(again);
        if (isAside(row)) {
          again = window.setTimeout(() => {
            observer.unobserve(row);
            observer.observe(row);
          }, SLIDE_MS);
          return;
        }
        // What the views around it and the window cut off is missing here.
        const { boundingClientRect: all, intersectionRect: shown } = entries[entries.length - 1];
        setSeen(all.height > 0 && shown.height > all.height - 2 && shown.width > all.width - 2);
      },
      { threshold: Array.from({ length: 21 }, (_, step) => step / 20) }
    );
    observer.observe(row);
    return () => {
      window.clearTimeout(again);
      observer.disconnect();
    };
  }, [row, watched]);
  return seen;
};
