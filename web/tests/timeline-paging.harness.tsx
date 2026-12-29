// A long list of which only a part is mounted, with what adds a page to that
// part as an end of it comes into view. The suite says what there is, moves
// the view, and reads what was asked for and where the rows stand.
import React, { StrictMode, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Root, createRoot } from 'react-dom/client';
import { useVirtualPaginator } from '../src/app/hooks/useVirtualPaginator';

type Range = { start: number; end: number };

type Given = {
  /** The number the first row has: less than before, and older rows have joined. */
  first: number;
  count: number;
  limit: number;
  /** Whether something stands for what is still to come at an end. */
  older: boolean;
  newer: boolean;
  /** The height of that. */
  ahead: number;
  /** How the view keeps its place: by the helper, by this page, or by nobody. */
  keeps: 'helper' | 'page' | 'nobody';
  /** Laid out from its bottom, as on an iPhone. */
  fromBottom: boolean;
  /** What is asked for is noted, but nothing is done. */
  deaf: boolean;
  /** Rows of no height known: they are not there to be found. */
  missing: number[];
  /** No row draws anything. */
  undrawn: boolean;
  /** Another name, other callbacks. */
  listener: string;
};

type Ask = {
  listener: string;
  what: 'rows' | 'older' | 'newer';
  range?: Range;
  /** The mounted rows as it was asked, and where each stood in the view. */
  was: Range;
  stood: Record<number, [number, number]>;
};

const VIEW = 400;
const START: Given = {
  first: 0,
  count: 200,
  limit: 20,
  older: true,
  newer: true,
  ahead: 60,
  keeps: 'helper',
  fromBottom: false,
  deaf: false,
  missing: [],
  undrawn: false,
  listener: 'one',
};

/** Rows of many heights, each always of its own. */
const heightOf = (row: number) => 24 + (((row % 7) + 7) % 7) * 9;

const asks: Ask[] = [];
const place = { late: false, unsure: false };
/** How often the element of a row was asked for. */
const lookups = { count: 0 };
let given = START;
let setPart: ((range: Range) => void) | undefined;
let look: (() => void) | undefined;
let part: Range = { start: 0, end: 0 };
let root: Root | undefined;
let strict = false;

const scroller = () => document.querySelector<HTMLElement>('[data-list]')!;
const rowElement = (row: number) =>
  document.querySelector<HTMLElement>(`[data-row="${row}"]`) ?? undefined;
const stands = () => {
  const { top } = scroller().getBoundingClientRect();
  return Object.fromEntries(
    [...document.querySelectorAll<HTMLElement>('[data-row]')].map((element) => {
      const box = element.getBoundingClientRect();
      return [Number(element.dataset.row), [box.top - top, box.bottom - top]];
    })
  ) as Record<number, [number, number]>;
};

function List({ now, initial }: { now: Given; initial: Range }) {
  const { first, count, limit, keeps, fromBottom, listener } = now;
  const [range, setRange] = useState(initial);
  const scrollRef = useRef<HTMLDivElement>(null);
  const nowRef = useRef(now);
  nowRef.current = now;
  const heldRef = useRef<{ row: number; top: number }>(undefined);

  const { observeBackAnchor, observeFrontAnchor, check } = useVirtualPaginator<HTMLElement>({
    count,
    limit,
    range,
    restoresScroll: keeps === 'helper',
    getScrollElement: useCallback(() => scrollRef.current, []),
    getItemElement: useCallback((index: number) => {
      lookups.count += 1;
      const row = nowRef.current.first + index;
      return nowRef.current.missing.includes(row) ? undefined : rowElement(row);
    }, []),
    onRangeChange: useCallback(
      (next: Range) => {
        asks.push({ listener, what: 'rows', range: next, was: part, stood: stands() });
        if (nowRef.current.deaf) return;
        const [row, at] =
          Object.entries(stands()).find(([, [, bottom]]) => bottom > 0) ?? ([] as never);
        heldRef.current = at && { row: Number(row), top: at[0] };
        setRange(next);
      },
      [listener]
    ),
    onEnd: useCallback(
      (back: boolean) => {
        asks.push({ listener, what: back ? 'older' : 'newer', was: part, stood: stands() });
      },
      [listener]
    ),
    isLate: useCallback(() => place.late, []),
    isUnsure: useCallback(() => place.unsure, []),
  });

  useLayoutEffect(() => {
    part = range;
    setPart = setRange;
    look = check;
    const held = heldRef.current;
    heldRef.current = undefined;
    const element = held && rowElement(held.row);
    const scroll = scrollRef.current;
    if (keeps !== 'page' || !element || !scroll) return;
    const top = element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    scroll.scrollTop += top - held.top;
  });

  const rows = [];
  const drawn = now.undrawn ? 0 : Math.min(range.end, count);
  for (let index = range.start; index < drawn; index += 1) {
    const row = first + index;
    rows.push(
      <div key={row} data-row={row} style={{ height: heightOf(row), flexShrink: 0 }}>
        {row}
      </div>
    );
  }
  return (
    <div
      ref={scrollRef}
      data-list
      style={{
        height: VIEW,
        width: 300,
        overflowY: 'scroll',
        overflowAnchor: 'none',
        ...(fromBottom && { display: 'flex', flexDirection: 'column-reverse' }),
      }}
    >
      <div>
        {(now.older || range.start > 0) && (
          <div key="older" ref={observeBackAnchor} data-older style={{ height: now.ahead }} />
        )}
        {rows}
        {(now.newer || range.end < count) && (
          <div key="newer" ref={observeFrontAnchor} data-newer style={{ height: now.ahead }} />
        )}
      </div>
    </div>
  );
}

let initial: Range = { start: 0, end: 0 };
const draw = (range?: Range) => {
  const list = <List now={given} initial={initial} />;
  flushSync(() => {
    root?.render(strict ? <StrictMode>{list}</StrictMode> : list);
    if (range) setPart?.(range);
  });
};

/** The next frame, and what the browser tells after it. */
const frame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, 0));
  });

const api = {
  VIEW,
  asks,
  place,
  lookups,
  heightOf,
  scroller,
  stands,
  part: () => part,

  /** A new list with these rows mounted, and the view `top` px below their start. */
  open(change: Partial<Given>, range: Range, top = 0, inStrict = false) {
    api.leave();
    asks.length = 0;
    Object.assign(place, { late: false, unsure: false });
    given = { ...START, ...change };
    initial = range;
    strict = inStrict;
    root = createRoot(document.getElementById('root')!);
    draw();
    scroller().scrollTop = top;
  },
  /** What there is has changed. */
  change(change: Partial<Given>, range?: Range) {
    given = { ...given, ...change };
    draw(range);
  },
  /** Other rows are mounted, by the page. */
  mountRows(range: Range) {
    flushSync(() => setPart?.(range));
  },
  leave() {
    root?.unmount();
    root = undefined;
  },
  check() {
    look?.();
  },
  /** Puts a row so far below the top of the view. */
  putRow(row: number, top: number) {
    scroller().scrollTop += stands()[row][0] - top;
  },
  /** Once nothing has been asked for, mounted or moved in some frames. */
  async rest(frames = 8) {
    let last = '';
    let still = 0;
    for (let count = 0; still < frames; count += 1) {
      if (count > 600) throw new Error('It never comes to rest');
      // eslint-disable-next-line no-await-in-loop
      await frame();
      const now = JSON.stringify([asks.length, part, scroller()?.scrollTop]);
      still = now === last ? still + 1 : 0;
      last = now;
    }
  },
};

declare global {
  interface Window {
    paging: typeof api;
  }
}
window.paging = api;
