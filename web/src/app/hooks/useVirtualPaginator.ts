import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

/** Rows by their index; `end` is the first one after them. */
export type ItemRange = { start: number; end: number };

type Options<T extends HTMLElement> = {
  scrollElement: () => T | null;
  /** The element of a mounted row, by its number among those loaded, if it has one. */
  rowElementAt: (index: number) => HTMLElement | undefined;
  /** The rows that are mounted. Another object is looked at anew, whatever its numbers. */
  mounted: ItemRange;
  /** Told which rows should be mounted. The caller may cut them, or ignore it. */
  onMount: (range: ItemRange) => void;
  /** How many rows are loaded, and how many of them join at once. */
  rowCount: number;
  pageRows: number;
  /** An end of what is loaded is in view: the oldest row (`older`) or the newest. */
  onRunOut?: (older: boolean) => void;
  /** Whether the view is kept in place here as rows join and leave. Else it is never scrolled. */
  restoresScroll?: boolean;
  /** Whether the scroll position is still the one from before the view was moved. */
  isLate?: () => boolean;
  /** Whether it can have been that when the browser last looked at the anchors. */
  isUnsure?: () => boolean;
};

/** What stands for the rows still to come at one end. */
type Anchor = {
  back: boolean;
  element: HTMLElement | null;
  /** The last element there was: the same one can be taken away and given again. */
  last?: HTMLElement;
  /** Whether rows were asked for since it came into view. */
  asked: boolean;
};

/** A row, and where it stood in the view when others were asked for. */
type Held = { index: number; top: number; range: ItemRange; count: number };

/** How many heights of the view a row can be away from it and stay mounted. */
const FAR_VIEWS = 2;

const isInView = (scroll: HTMLElement, element: HTMLElement): boolean => {
  // Hidden, it has no place at all.
  if (element.getClientRects().length === 0) return false;
  const view = scroll.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return box.bottom >= view.top && box.top <= view.bottom;
};

/**
 * How far what the list holds reaches beyond the view, at its end or its start.
 * Measured, and not taken from the scroll position: that counts from the bottom
 * in some lists, and rows can be out of its reach.
 */
const reachBeyond = (scroll: HTMLElement, view: DOMRect, atEnd: boolean): number =>
  Math.max(
    0,
    ...Array.from(scroll.children, (child) => {
      const box = child.getBoundingClientRect();
      return atEnd ? box.bottom - view.bottom : view.top - box.top;
    })
  );

/**
 * The outermost row to stay at the newer end (`atEnd`) or the older one, as
 * others join at the opposite end. A row without an element does not hold those
 * beyond it, but does not leave either if all that can be seen is near. With
 * all of them far, the one next to where the others join stays.
 */
const outermostToStay = <T extends HTMLElement>(
  { mounted: range, rowElementAt }: Options<T>,
  scroll: HTMLElement,
  atEnd: boolean
): number => {
  const view = scroll.getBoundingClientRect();
  const far = FAR_VIEWS * view.height;
  const outermost = atEnd ? range.end - 1 : range.start;
  // No row can be far: none has to be looked for, however many are mounted.
  if (reachBeyond(scroll, view, atEnd) <= far) return outermost;
  let nearestFar: number | undefined;
  for (let index = outermost; index >= range.start && index < range.end; index += atEnd ? -1 : 1) {
    const box = rowElementAt(index)?.getBoundingClientRect();
    if (box) {
      const isFar = atEnd ? box.top >= view.bottom + far : box.bottom <= view.top - far;
      if (!isFar) return nearestFar === undefined ? outermost : index;
      nearestFar = index;
    }
  }
  return nearestFar ?? outermost;
};

/** The mounted row next to where others join, and its place in the view. */
const holdRow = <T extends HTMLElement>(
  { mounted: range, rowCount: count, rowElementAt }: Options<T>,
  scroll: HTMLElement,
  back: boolean
): Held | undefined => {
  for (
    let index = back ? range.start : range.end - 1;
    index >= range.start && index < range.end;
    index += back ? 1 : -1
  ) {
    const box = rowElementAt(index)?.getBoundingClientRect();
    if (box) return { index, top: box.top - scroll.getBoundingClientRect().top, range, count };
  }
  return undefined;
};

/**
 * Of a long list only some rows are mounted. This tells when a page of rows is
 * to join them, and which leave at the other end: once an anchor, the element
 * that stands for the rows still to come at an end, comes into view.
 *
 * Each arrival of an anchor asks once, whatever becomes of it. It is looked at
 * again when `mounted` is another object or the caller hands over other
 * functions, so that a view with too little in it is filled page by page, and
 * by `check`.
 */
export const useVirtualPaginator = <T extends HTMLElement>(options: Options<T>) => {
  const { mounted: range, rowCount: count, restoresScroll = true } = options;
  const { onMount, onRunOut, scrollElement, rowElementAt, isLate, isUnsure } = options;

  const latest = useRef(options);
  const olderRef = useRef<Anchor>({ back: true, element: null, asked: false });
  const newerRef = useRef<Anchor>({ back: false, element: null, asked: false });
  const observerRef = useRef<IntersectionObserver>(undefined);
  const lookedAtRef = useRef(range);
  const heldRef = useRef<Held>(undefined);

  // Before the frame is drawn, and before the caller puts right what is left.
  useLayoutEffect(() => {
    latest.current = options;
    const held = heldRef.current;
    if (!held || held.range === range) return;
    heldRef.current = undefined;
    // With other rows loaded the same index is another row.
    if (!restoresScroll || held.count !== count) return;
    if (held.range.start === range.start && held.range.end === range.end) return;
    const scroll = scrollElement();
    const row = rowElementAt(held.index);
    if (!scroll || !row) return;
    const by = row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - held.top;
    if (by !== 0) scroll.scrollTo({ top: scroll.scrollTop + by, behavior: 'instant' });
  });

  const ask = useCallback((anchor: Anchor) => {
    const now = latest.current;
    const { back } = anchor;
    const { start, end } = now.mounted;
    // eslint-disable-next-line no-param-reassign
    anchor.asked = true;
    if (back ? start <= 0 : end >= now.rowCount) {
      now.onRunOut?.(back);
      return;
    }
    const scroll = now.scrollElement();
    if (!scroll) return;
    const stays = outermostToStay(now, scroll, back);
    if (now.restoresScroll ?? true) heldRef.current = holdRow(now, scroll, back);
    now.onMount(
      back
        ? { start: Math.max(0, start - now.pageRows), end: stays + 1 }
        : { start: stays, end: Math.min(now.rowCount, end + now.pageRows) }
    );
  }, []);

  /** Looks where the anchors are now. With both in view the older one goes first. */
  const check = useCallback(() => {
    const scroll = latest.current.scrollElement();
    if (!scroll || latest.current.isLate?.()) return;
    const anchor = [olderRef.current, newerRef.current].find(
      ({ element }) => element && isInView(scroll, element)
    );
    if (anchor) ask(anchor);
  }, [ask]);

  useEffect(() => {
    const anchors = [olderRef.current, newerRef.current];
    const observer = new IntersectionObserver(
      (entries) => {
        // What it saw before it was stopped can still be told.
        if (observerRef.current !== observer) return;
        const late = latest.current.isLate?.();
        const scroll = latest.current.scrollElement();
        const looks = scroll && latest.current.isUnsure?.();
        entries.forEach(({ target, isIntersecting }) => {
          const anchor = anchors.find(({ element }) => element === target);
          if (!anchor?.element) return;
          const inView = looks ? isInView(scroll, anchor.element) : isIntersecting;
          if (!inView) anchor.asked = false;
          else if (!late && !anchor.asked) ask(anchor);
        });
      },
      { root: scrollElement() }
    );
    observerRef.current = observer;
    anchors.forEach((anchor) => {
      // eslint-disable-next-line no-param-reassign
      anchor.asked = false;
      if (anchor.element) observer.observe(anchor.element);
    });
    // As the list opens, what the browser tells first is soon enough: the
    // caller has yet to scroll it to its place.
    if (lookedAtRef.current !== range) {
      lookedAtRef.current = range;
      check();
    }
    return () => {
      observer.disconnect();
      observerRef.current = undefined;
    };
  }, [
    count,
    range,
    onMount,
    onRunOut,
    scrollElement,
    rowElementAt,
    restoresScroll,
    isLate,
    isUnsure,
    ask,
    check,
  ]);

  const setElement = useCallback((anchor: Anchor, element: HTMLElement | null) => {
    if (anchor.element) observerRef.current?.unobserve(anchor.element);
    /* eslint-disable no-param-reassign */
    anchor.element = element;
    if (!element) return;
    if (element !== anchor.last) anchor.asked = false;
    anchor.last = element;
    /* eslint-enable no-param-reassign */
    observerRef.current?.observe(element);
  }, []);
  const watchOlder = useCallback(
    (element: HTMLElement | null) => setElement(olderRef.current, element),
    [setElement]
  );
  const watchNewer = useCallback(
    (element: HTMLElement | null) => setElement(newerRef.current, element),
    [setElement]
  );

  return { watchOlder, watchNewer, check };
};
