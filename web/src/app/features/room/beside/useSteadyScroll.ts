import { RefObject, useEffect } from 'react';

/** The rows in view, with how far below the top of the list each stands, and how far it is scrolled. */
type Held = { rows: { row: Element; at: number }[]; scrolled: number };

const inView = (scroll: HTMLElement): Held => {
  const top = scroll.getBoundingClientRect();
  const rows = Array.from(scroll.querySelectorAll('[data-beside-row]'))
    .map((row) => ({ row, box: row.getBoundingClientRect() }))
    .filter(({ box }) => box.bottom > top.top && box.top < top.bottom)
    .map(({ row, box }) => ({ row, at: box.top - top.top }));
  return { rows, scrolled: scroll.scrollTop };
};

/**
 * How far the user scrolled since `held`: some browsers scroll first and tell
 * it later. A list that got too short is moved to its new end, by nobody.
 */
const scrolledSince = (scroll: HTMLElement, held: Held): number => {
  const by = scroll.scrollTop - held.scrolled;
  const atEnd = scroll.scrollTop >= scroll.scrollHeight - scroll.clientHeight - 1;
  return by < 0 && atEnd ? 0 : by;
};

/**
 * Keeps what is read in a scrolled list where it is on the screen while rows
 * above it come, go or get another height. At its top the list stays at the
 * top: a new row is seen there.
 */
export const useSteadyScroll = (
  scrollRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>
): void => {
  useEffect(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    if (!scroll || !content) return undefined;
    let held = inView(scroll);
    const note = () => {
      held = inView(scroll);
    };
    // Runs once the rows were laid out and before they are painted.
    const observer = new ResizeObserver(() => {
      const kept = scroll.scrollTop > 0 && held.rows.find(({ row }) => row.isConnected);
      if (kept) {
        const at = kept.row.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        const off = at - (kept.at - scrolledSince(scroll, held));
        if (Math.abs(off) > 0.5) scroll.scrollBy({ top: off, behavior: 'instant' });
      }
      note();
    });
    observer.observe(content);
    scroll.addEventListener('scroll', note, { passive: true });
    return () => {
      observer.disconnect();
      scroll.removeEventListener('scroll', note);
    };
  }, [scrollRef, contentRef]);
};
