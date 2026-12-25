import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { textScale } from '../../utils/textScale';
import { readItem } from './components/Item';
import {
  BoardGroup,
  BoardLayout,
  NAME_HEIGHT,
  drawnGroups,
  groupsInSight,
  itemKey,
  keptScroll,
  layoutOf,
} from './boardLayout';

/** What is drawn changes in steps this high, not with every pixel. */
const STEP = 100;

type Held = { group: string; key: string };
const sameHeld = (a?: Held, b?: Held) => a?.group === b?.group && a?.key === b?.key;

/** The item with the focus: it is kept while it is out of sight, for the keys to go on from it. */
const heldIn = (scroller: HTMLElement): Held | undefined => {
  const { activeElement } = document;
  const group = scroller.contains(activeElement) && activeElement?.closest('[data-group-id]');
  const info = group && activeElement instanceof HTMLElement && readItem(activeElement);
  return info
    ? { group: group.getAttribute('data-group-id') ?? '', key: itemKey(info.data, info.shortcode) }
    : undefined;
};

const seenIn = ({ scrollTop, clientHeight }: HTMLElement, layout: BoardLayout): string[] =>
  groupsInSight(layout, scrollTop / textScale(), clientHeight / textScale());

/** How high the names are that take more than a line, tried out in `gauge`. */
const longNames = (gauge: HTMLElement, names: string[]): Map<string, number> => {
  const scale = textScale();
  const heights = names.map((name) => {
    gauge.replaceChildren(name);
    return [name, gauge.getBoundingClientRect().height / scale] as const;
  });
  gauge.replaceChildren();
  return new Map(heights.filter(([, height]) => height > NAME_HEIGHT + 1));
};
const NO_LONG_NAMES: ReadonlyMap<string, number> = new Map();

/**
 * The part of the board's list that is drawn, and where the list stands. When
 * its groups change it stays at what is in sight; another `start` (a tab, a
 * query) takes it to its top. `gaugeRef` is for an unseen name of a group.
 */
export const useBoardView = (groups: BoardGroup[], itemSize: number, start: string) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const gaugeRef = useRef<HTMLLabelElement>(null);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const [nameHeights, setNameHeights] = useState(NO_LONG_NAMES);
  const [step, setStep] = useState(0);
  const [standsAt, setStandsAt] = useState<string>();
  const [held, setHeld] = useState<Held>();
  const layout = useMemo(
    () => layoutOf(groups, width, itemSize, nameHeights),
    [groups, width, itemSize, nameHeights]
  );
  /** What is on the screen, and how far it was scrolled when that was last known. */
  const shown = useRef({ layout, start, scrolled: 0 });
  /** A group gone to that was in sight already, as at the end of the list, with those beside it. */
  const wentTo = useRef<{ id: string; inSight: string[] }>(undefined);

  const look = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    shown.current.scrolled = scroller.scrollTop / textScale();
    setStep(Math.round(shown.current.scrolled / STEP));
    const inSight = seenIn(scroller, shown.current.layout);
    if (inSight.join() !== wentTo.current?.inSight.join()) wentTo.current = undefined;
    setStandsAt(wentTo.current?.id ?? inSight[0]);
    const focused = heldIn(scroller);
    setHeld((before) => (sameHeld(before, focused) ? before : focused));
  }, []);

  const scrollTo = useCallback((y: number) => {
    if (scrollRef.current) scrollRef.current.scrollTop = y * textScale();
  }, []);

  useLayoutEffect(() => {
    const [scroller, list] = [scrollRef.current, listRef.current];
    if (!scroller || !list) return undefined;
    const measure = () => {
      const scale = textScale();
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
    // A key can move the focus on before the list has scrolled there.
    scroller.addEventListener('focusin', look);
    return () => {
      observer.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('focusin', look);
    };
  }, [look]);

  // Names change seldom, what is searched often.
  const names = JSON.stringify(groups.map(({ name }) => name));
  useLayoutEffect(() => {
    if (!gaugeRef.current || width === 0) return;
    const long = longNames(gaugeRef.current, JSON.parse(names));
    setNameHeights((before) => (before.size + long.size === 0 ? before : long));
  }, [names, width]);

  useLayoutEffect(() => {
    const { layout: before, start: startBefore, scrolled } = shown.current;
    shown.current = { layout, start, scrolled };
    if (startBefore !== start) scrollTo(0);
    // Also where that is the same: the browser scrolls up by itself as a list gets shorter.
    else if (before !== layout) scrollTo(keptScroll(before, layout, scrolled));
    wentTo.current = undefined;
    look();
  }, [layout, start, scrollTo, look]);

  /**
   * Brings a group to the top, or as near as the end of the list lets it. The
   * list stands at it then, unless others came in sight.
   */
  const goTo = useCallback(
    (id: string) => {
      const scroller = scrollRef.current;
      const place = shown.current.layout.places.find(({ group }) => group.id === id);
      if (!scroller || !place) return;
      wentTo.current = { id, inSight: seenIn(scroller, shown.current.layout) };
      scrollTo(place.top);
      look();
    },
    [scrollTo, look]
  );

  const drawn = useMemo(
    // Before the list was measured nothing has its place.
    () => (width > 0 ? drawnGroups(layout, step * STEP, height, held) : []),
    [layout, width, step, height, held]
  );
  return { scrollRef, listRef, gaugeRef, layout, drawn, standsAt, goTo };
};
