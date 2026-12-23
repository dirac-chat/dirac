import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { getEmojiItemInfo } from './components/Item';
import { BoardGroup, drawnGroups, groupAt, itemKey, keptScroll, layoutOf } from './boardLayout';

/** What is drawn changes in steps this high, not with every pixel. */
const STEP = 100;

type Held = { group: string; key: string };
const sameHeld = (a?: Held, b?: Held) => a?.group === b?.group && a?.key === b?.key;

/** The item with the focus: it is kept while it is out of sight, or the focus would be nowhere. */
const heldIn = (scroller: HTMLElement): Held | undefined => {
  const { activeElement } = document;
  const group = scroller.contains(activeElement) && activeElement?.closest('[data-group-id]');
  const info = group && activeElement && getEmojiItemInfo(activeElement);
  return info
    ? { group: group.getAttribute('data-group-id') ?? '', key: itemKey(info.data, info.shortcode) }
    : undefined;
};

/** How many px on the screen one of the layout's is: the text size can be another. */
const screenScale = () => parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;

/**
 * The part of the board's list that is drawn, and where the list stands. When
 * its groups change it stays at what is in sight; another `start` (a tab, a
 * query) takes it to its top.
 */
export const useBoardView = (groups: BoardGroup[], itemSize: number, start: string) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const [step, setStep] = useState(0);
  const [standsAt, setStandsAt] = useState<string>();
  const [held, setHeld] = useState<Held>();
  const layout = useMemo(() => layoutOf(groups, width, itemSize), [groups, width, itemSize]);
  /** What is on the screen, and how far it was scrolled when that was last known. */
  const shown = useRef({ layout, start, scrolled: 0 });

  const look = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const scrolled = scroller.scrollTop / screenScale();
    shown.current.scrolled = scrolled;
    setStep(Math.round(scrolled / STEP));
    setStandsAt(groupAt(shown.current.layout, scrolled));
    const now = heldIn(scroller);
    setHeld((before) => (sameHeld(before, now) ? before : now));
  }, []);

  const scrollTo = useCallback((y: number) => {
    if (scrollRef.current) scrollRef.current.scrollTop = y * screenScale();
  }, []);

  useLayoutEffect(() => {
    const [scroller, list] = [scrollRef.current, listRef.current];
    if (!scroller || !list) return undefined;
    const measure = () => {
      const scale = screenScale();
      setWidth(list.getBoundingClientRect().width / scale);
      setHeight(scroller.clientHeight / scale);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    observer.observe(list);
    // Drawn at once, before the browser shows a place where nothing is yet.
    const onScroll = () => flushSync(look);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener('scroll', onScroll);
    };
  }, [look]);

  useLayoutEffect(() => {
    const { layout: before, start: startBefore, scrolled } = shown.current;
    shown.current = { layout, start, scrolled };
    if (startBefore !== start) scrollTo(0);
    // Also where that is the same: the browser scrolls up by itself as a list gets shorter.
    else if (before !== layout) scrollTo(keptScroll(before, layout, scrolled));
    look();
  }, [layout, start, scrollTo, look]);

  /** Brings a group to the top. */
  const goTo = useCallback(
    (id: string) => {
      const place = shown.current.layout.places.find(({ group }) => group.id === id);
      if (place) scrollTo(place.top);
    },
    [scrollTo]
  );

  const drawn = useMemo(
    // Before the list was measured nothing has its place.
    () => (width > 0 ? drawnGroups(layout, step * STEP, height, held) : []),
    [layout, width, step, height, held]
  );
  return { scrollRef, listRef, layout, drawn, standsAt, goTo };
};
