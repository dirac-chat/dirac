import { useLayoutEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { callRowAtom } from '../state/callEmbed';

/** How often it is looked at besides: for what covers the row without moving it. */
const LOOK_MS = 400;

/**
 * Whether all of the row can be seen and pressed, by what is on top at its edges. What lies over
 * the whole window (a dialog, a menu, a tooltip) does not count: it is no part of the layout and
 * covers the bar too. No answer while the page slides aside for the list of rooms, or back.
 */
const inSight = (row: HTMLElement): boolean | undefined => {
  const layout = row.closest('[data-testid="client-layout"]');
  if (!layout) return false;
  const page = row.closest('[data-testid="client-content"]');
  if (page && Math.abs(page.getBoundingClientRect().left - layout.getBoundingClientRect().left) > 1)
    return undefined;
  const { left, top, width, height } = row.getBoundingClientRect();
  if (width === 0 || height === 0) return false;
  const [right, bottom, middle, center] = [
    left + width,
    top + height,
    top + height / 2,
    left + width / 2,
  ];
  return [
    [center, top + 2],
    [center, bottom - 2],
    [left + 2, middle],
    [right - 2, middle],
  ].every(([x, y]) => {
    const seen = document.elementsFromPoint(x, y).find((one) => layout.contains(one));
    return !!seen && row.contains(seen);
  });
};

/**
 * Whether the running call's own row of buttons, or what stands in its place, is in sight in the
 * open room: measured, whatever it is that hides it. Only while `watched`; otherwise true.
 */
export const useCallRowInSight = (watched: boolean): boolean => {
  const row = useAtomValue(callRowAtom);
  const [seen, setSeen] = useState(true);
  useLayoutEffect(() => {
    if (!watched) {
      setSeen(true);
      return undefined;
    }
    const look = () => setSeen((before) => (row ? inSight(row) ?? before : false));
    // A room that opens has its row a moment later.
    if (row) look();
    const observer = new IntersectionObserver(look, { threshold: [0, 0.25, 0.5, 0.75, 0.95, 1] });
    if (row) observer.observe(row);
    const timer = window.setInterval(look, LOOK_MS);
    return () => {
      observer.disconnect();
      window.clearInterval(timer);
    };
  }, [row, watched]);
  return seen;
};
