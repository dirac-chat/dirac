import React, {
  ReactNode,
  RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { Text } from 'folds';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTypingUsers } from '../../../hooks/useTypingUsers';
import type { Presence } from '../../../hooks/useUserPresence';
import { useOpenPersonCard, useOpenedPersonCard } from '../../../state/personCard';
import { useSetting } from '../../../state/preferences';
import { MemberListItem, isMemberListHeader } from '../memberList';
import { RowStart, rowsMoved } from '../steadyRows';
import { MemberRow } from './MemberRow';
import * as css from '../MembersDrawer.css';

/** How high a row is before it was measured, in pixels at a zoom of 100 %. */
const ROW = 40;
const HEADING = 44;
const FIRST_HEADING = 32;
/** The rows drawn beyond those in view, on each side. */
const BEYOND = 10;

/** Begins the key of a heading, which no user ID does. */
const HEADING_KEY = '#';

/** A name of its own for each row, which it keeps wherever it goes. */
const keysOf = (items: readonly MemberListItem[]): string[] => {
  const headings = new Map<string, number>();
  return items.map((item) => {
    if (!isMemberListHeader(item)) return item.userId;
    // A room can give two of its roles one name.
    const nth = headings.get(item.name) ?? 0;
    headings.set(item.name, nth + 1);
    return `${HEADING_KEY}${nth} ${item.name}`;
  });
};

/** For each row, how many members stand up to it and with it. */
const placesOf = (items: readonly MemberListItem[]): number[] => {
  let members = 0;
  return items.map((item) => {
    if (!isMemberListHeader(item)) members += 1;
    return members;
  });
};

/** Which of the rows, in order, has this place: the last one that starts by then. */
const rowAt = (rows: readonly RowStart[], place: number): number => {
  const next = rows.findIndex(({ start }) => start > place);
  return next < 0 ? rows.length - 1 : Math.max(0, next - 1);
};

type Shown = {
  items: readonly MemberListItem[];
  picked: string;
  rows: RowStart[];
};

/**
 * Keeps the focus in the list when a card closes whose row is gone: on the row
 * that has its place by now, or the last one.
 */
const useFocusAfterCard = (
  listRef: RefObject<HTMLElement | null>,
  items: readonly MemberListItem[],
  openedId: string | undefined
) => {
  const from = useRef<{ userId: string; at: number }>(undefined);
  const itemsNow = useRef(items);
  itemsNow.current = items;
  useEffect(() => {
    if (!openedId || from.current?.userId !== openedId) return;
    const at = items.findIndex((item) => !isMemberListHeader(item) && item.userId === openedId);
    if (at >= 0) from.current = { userId: openedId, at };
  }, [items, openedId]);

  useEffect(() => {
    if (openedId || !from.current) return undefined;
    const { userId, at } = from.current;
    from.current = undefined;
    // The card gives the focus back itself where the row is still there, else
    // to a row that had it earlier, or to nothing.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const { activeElement } = document;
        const nowhere = !activeElement || activeElement === document.body;
        if (!nowhere && !listRef.current?.contains(activeElement)) return;
        const members = itemsNow.current.flatMap((item, index) =>
          isMemberListHeader(item) ? [] : [{ id: item.userId, index }]
        );
        if (members.some(({ id }) => id === userId)) return;
        const next = members.find(({ index }) => index >= at) ?? members[members.length - 1];
        if (!next) return;
        listRef.current
          ?.querySelector<HTMLElement>(`[data-user-id="${CSS.escape(next.id)}"]`)
          ?.focus({ preventScroll: true });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [openedId, listRef]);

  return useCallback((userId: string) => {
    const at = itemsNow.current.findIndex(
      (item) => !isMemberListHeader(item) && item.userId === userId
    );
    from.current = { userId, at };
  }, []);
};

type MemberRowsProps = {
  roomId: string;
  items: readonly MemberListItem[];
  /** What the user chose of the list: a layout that comes with another choice is taken as it is. */
  picked: string;
  presence: ReadonlyMap<string, Presence | undefined>;
  /** What scrolls the list, once it is there. */
  scroller: HTMLElement | null;
  pointerY: RefObject<number | undefined>;
  /** Told who is on screen, once the list stands still. */
  onInView: (userIds: string[]) => void;
};

/**
 * The members under their headings, of which only those in or near view are in
 * the page. Whoever comes, goes or changes above the row somebody looks at,
 * that row stays where it is.
 */
export function MemberRows({
  roomId,
  items,
  picked,
  presence,
  scroller,
  pointerY,
  onInView,
}: MemberRowsProps): ReactNode {
  const listRef = useRef<HTMLDivElement>(null);
  const [zoom] = useSetting('zoom');
  const keys = useMemo(() => keysOf(items), [items]);
  const places = useMemo(() => placesOf(items), [items]);
  const memberCount = places[places.length - 1] ?? 0;
  const typing = useTypingUsers(roomId);

  // How far below the top of what scrolls the first row starts.
  const [above, setAbove] = useState(0);
  const heading = (index: number) => isMemberListHeader(items[index]);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller,
    estimateSize: (index) => {
      if (!heading(index)) return (ROW * zoom) / 100;
      return ((index === 0 ? FIRST_HEADING : HEADING) * zoom) / 100;
    },
    // The first heading is lower than the others: it is measured as another.
    getItemKey: useCallback(
      (index: number) => (index === 0 ? `first ${keys[index]}` : keys[index]),
      [keys]
    ),
    overscan: BEYOND,
    scrollMargin: above,
  });
  const drawn = virtualizer.getVirtualItems();

  const [, drawAgain] = useReducer((count: number) => count + 1, 0);
  const shown = useRef<Shown>(undefined);
  useLayoutEffect(() => {
    const list = listRef.current;
    const before = shown.current;
    shown.current = {
      items,
      picked,
      rows: drawn.map(({ index, start }) => ({ key: keys[index], start })),
    };
    if (!scroller || !list || !before) return;
    if (before.items === items || before.picked !== picked || before.rows.length === 0) return;

    const scrolled = virtualizer.scrollOffset ?? 0;
    const pointer = pointerY.current;
    let at: number;
    if (pointer !== undefined) {
      const place = pointer - scroller.getBoundingClientRect().top + scrolled;
      // Over the buttons above the rows, which stay by themselves.
      if (place < before.rows[0].start) return;
      at = rowAt(before.rows, place);
    } else {
      // At its very top one is to see who joins.
      if (scrolled <= 0) return;
      at = rowAt(before.rows, scrolled);
    }
    const indexOf = new Map(keys.map((key, index) => [key, index]));
    const moved = rowsMoved(before.rows, at, (key) => {
      const index = key.startsWith(HEADING_KEY) ? undefined : indexOf.get(key);
      return index === undefined ? undefined : virtualizer.measurementsCache[index]?.start;
    });
    if (moved === 0) return;
    scroller.scrollTo({ top: scrolled + moved });
    // The rows of the new place are drawn before anything is painted.
    virtualizer.scrollOffset = scroller.scrollTop;
    drawAgain();
  });

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!scroller || !list) return undefined;
    const measure = () =>
      setAbove(
        Math.round(
          list.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top +
            scroller.scrollTop
        )
      );
    measure();
    const first = list.parentElement?.firstElementChild;
    if (!first || first === list) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(first);
    return () => observer.disconnect();
  }, [scroller]);

  const { range, isScrolling } = virtualizer;
  const [start, end] = [range?.startIndex, range?.endIndex];
  useEffect(() => {
    if (items.length === 0) onInView([]);
    if (isScrolling || start === undefined || end === undefined) return;
    onInView(
      items.slice(start, end + 1).flatMap((item) => (isMemberListHeader(item) ? [] : [item.userId]))
    );
  }, [items, start, end, isScrolling, onInView]);

  const opened = useOpenedPersonCard();
  const openedId = opened?.roomId === roomId ? opened.userId : undefined;
  const openCard = useOpenPersonCard();
  const noteRow = useFocusAfterCard(listRef, items, openedId);
  const press = useCallback(
    (userId: string, row: HTMLElement) => {
      noteRow(userId);
      openCard(roomId, userId, row.getBoundingClientRect(), 'Left');
    },
    [noteRow, openCard, roomId]
  );

  return (
    <div
      ref={listRef}
      role={memberCount > 0 ? 'list' : undefined}
      className={css.Rows}
      style={{ height: virtualizer.getTotalSize() }}
    >
      {drawn.map(({ index, start: from }) => {
        const item = items[index];
        const place = {
          'data-index': index,
          ref: virtualizer.measureElement,
          className: css.Place,
          style: { transform: `translateY(${from - above}px)` },
        };
        if (isMemberListHeader(item)) {
          return (
            <div key={keys[index]} role="presentation" {...place}>
              <Text as="h3" size="L400" className={index === 0 ? css.FirstHeading : css.Heading}>
                {`${item.name} — ${item.count}`}
              </Text>
            </div>
          );
        }
        const { userId } = item;
        return (
          <div
            key={keys[index]}
            role="listitem"
            aria-setsize={memberCount}
            aria-posinset={places[index]}
            {...place}
          >
            <MemberRow
              member={item}
              presence={presence.get(userId)}
              typing={typing.includes(userId)}
              opened={userId === openedId}
              onPress={press}
            />
          </div>
        );
      })}
    </div>
  );
}
