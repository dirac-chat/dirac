import {
  RefObject,
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { takeCarriedPosition } from '../../../state/updateCarry';
import { takesRelativeMoves } from '../../../utils/dom';
import { useVirtualPaginator } from '../../../hooks/useVirtualPaginator';
import { TimelineItem } from '../../../../backend/protocol.gen';
import { useStreamStatus } from '../../../../backend/hooks';
import { RoomVisit, TimelineRow, rowForEvent } from '../timelineRows';
import { TimelineLiveHandoff } from './handoff';
import { TimelineParams, PAGE_ROWS, wordsIn } from './shared';
import { useNewMessagesLine } from './useNewMessagesLine';
import { TimelineWindow } from './useRowWindow';
import { TimelinePages } from './useTimelinePages';
import { TimelineScroll } from './useTimelineScroll';
import { TimelineView } from './useViewPlace';

/** How long a room on screen waits for its count before it is read without. */
const COUNT_WAIT_MS = 3000;
const TIMELINE_CONTENT = '[data-item-id], [data-room-intro]';
/**
 * How long the message a jump went to stays highlighted: one run of its
 * animation, as in v1.9.3.
 */
const JUMP_HIGHLIGHT_MS = 2000;

type Props = {
  account: string;
  roomId: string;
  params: TimelineParams;
  items: ReadonlyArray<TimelineItem>;
  allRows: TimelineRow[];
  status: ReturnType<typeof useStreamStatus>;
  live: boolean;
  eventId?: string;
  /** The message the thread opened at is still looked for (`useOpeningSearch`). */
  searching: boolean;
  visit: RoomVisit;
  liveHandoff?: TimelineLiveHandoff;
  roomInputRef: RefObject<HTMLElement | null>;
  onJump: (eventId?: string, follow?: TimelineLiveHandoff) => void;
  onHold: (scroll: HTMLElement) => void;
  onReady: () => void;
  onPainted: () => void;
  onClosed: () => void;
  itemsRef: RefObject<ReadonlyArray<TimelineItem>>;
  unreadLine: ReturnType<typeof useNewMessagesLine>;
  win: TimelineWindow;
  viewPlace: TimelineView;
  pages: TimelinePages;
  scrolling: TimelineScroll;
};

/**
 * Puts the view where the timeline opens, or at the message the address names,
 * and back there after every change.
 */
export const useTimelineOpening = (props: Props) => {
  const { account, roomId, params, items, allRows, status, live, eventId, visit } = props;
  const { searching } = props;
  const { liveHandoff, roomInputRef, onJump, onHold, onReady, onPainted, onClosed } = props;
  const { itemsRef, unreadLine, win, viewPlace, pages, scrolling } = props;
  const { counted, setCounted, holdOpening, markerPending, syncCounting, synced } = unreadLine;
  const { allRowsRef, following, followingRef, range, rangeRef, rowWindow, rows } = win;
  const { setRange, showRowsAround } = win;
  const { contentRef, eventAnchorRef, linkedId, linkedJump, linkedRow, pinToBottom, place } =
    viewPlace;
  const {
    pinnedRef,
    placedLinkRef,
    positioned,
    positionedRef,
    noteUntold,
    recordAnchor,
    restorePosition,
  } = viewPlace;
  const { revealJump, scheduleMarkRead, scrollRef, setFollowingState, setHighlight } = viewPlace;
  const { setManualSeek, setPositioned, setReveal } = viewPlace;
  const { backFailedFor, checkLoadOlder, loadNewer, loadOlder, loadRetry, loadingBack } = pages;
  const { newerPage, newerToCome, olderPage, olderToCome } = pages;
  const { atMountedEnd, handleScroll, joinLiveAtEnd } = scrolling;

  // The opening's line, when it could not be placed yet (`lineOwed` below).
  const lineOwedRef = useRef<{ at: number; waitingForMarker: boolean }>(undefined);
  /** The view keeps this row where it is now, until the user scrolls. */
  const holdAt = useCallback(
    (
      scroll: HTMLElement,
      element: HTMLElement,
      id: string,
      more: { words?: number; viewThen?: number }
    ) => {
      eventAnchorRef.current = {
        id,
        ...place.of(element),
        scrollTop: scroll.scrollTop,
        words: wordsIn(element),
        ...more,
      };
    },
    [place, eventAnchorRef]
  );
  /**
   * Puts the newest message where the timeline this one takes over from had it.
   * Its end is what stays: whether it has its sender's name above it depends on
   * the message before it, which can be still to come.
   */
  const placeNewest = useCallback(
    (scroll: HTMLElement) => {
      const newest = liveHandoff?.newest;
      if (!newest || newest.until <= performance.now()) return false;
      const found = rowForEvent(itemsRef.current, allRowsRef.current, newest.eventId);
      const id = found?.exact ? found.row.item.id : undefined;
      const element =
        id && contentRef.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`);
      if (!element) return false;
      setFollowingState(false);
      place.putAt(element, newest.bottom - element.offsetHeight, Infinity, Infinity);
      holdAt(scroll, element, id, { viewThen: scroll.clientHeight });
      return true;
    },
    [liveHandoff, place, holdAt, setFollowingState, itemsRef, allRowsRef, contentRef]
  );

  // Keep the address pending until its row has a viewport to scroll in.
  const placeLinked = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll || status !== 'ready' || !linkedId || linkedJump.target() !== linkedId)
      return false;
    if (!revealJump && placedLinkRef.current === linkedId) return false;
    if (!linkedRow) return false;

    const { row } = linkedRow;
    let { exact } = linkedRow;
    // A picture in a group is found in it.
    let { id } = row.images?.find((image) => image.eventId === linkedId) ?? row.item;
    const elementOf = (itemId: string) =>
      contentRef.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(itemId)}"]`);
    let element = elementOf(id);
    if (!element) {
      const index = allRows.indexOf(row);
      const { start, end } = rangeRef.current;
      if (index < start || index >= end) {
        showRowsAround(index);
        return true;
      }
      // Mounted, but its row shows nothing (a state event the parser hides):
      // the view goes to the nearest row that shows.
      for (let distance = 1; !element && distance < end - start; distance += 1) {
        const near = [allRows[index - distance], allRows[index + distance]].find(
          (candidate, side) =>
            candidate &&
            (side === 0 ? index - distance >= start : index + distance < end) &&
            !!elementOf(candidate.item.id)
        );
        if (near) {
          id = near.item.id;
          element = elementOf(id);
          exact = false;
        }
      }
      if (!element) return true;
    }
    const viewport = scroll.getBoundingClientRect();
    if (viewport.height === 0) return true;

    const box = element.getBoundingClientRect();
    // Where an update's reload found the user reading: the same place, unmarked.
    const carried = exact ? takeCarriedPosition(account, roomId, linkedId) : undefined;
    if (carried) exact = false;
    let top = exact ? Math.max(0, (viewport.height - box.height) / 2) : 0;
    let words = wordsIn(element);
    // Partly above the view, as the user left it, or within it. Its words go to
    // where they were, with its sender's name above them or not.
    if (carried) {
      top = carried.top;
      // An older version did not say: its place is of the row among the others.
      if (carried.words === undefined) words = undefined;
      else if (words !== undefined) top += carried.words - words;
      top = Math.min(Math.max(-box.height, top), viewport.height - 1);
    }
    place.halt();
    // The message can come before those around it: it goes to its place all the
    // same, and stays there as they come.
    const more = (side: boolean) => (side ? Infinity : 0);
    place.putAt(element, top, more(olderToCome), more(newerToCome));
    holdAt(scroll, element, id, { words });
    positionedRef.current = true;
    setPositioned(true);
    const atBottom = live && atMountedEnd(scroll, 2);
    setFollowingState(atBottom);
    if (atBottom) {
      eventAnchorRef.current = undefined;
      pinToBottom(scroll);
    }
    setHighlight(exact ? { id, until: performance.now() + JUMP_HIGHLIGHT_MS } : undefined);
    if (revealJump) setReveal(undefined);
    else placedLinkRef.current = linkedId;
    recordAnchor();
    return true;
  }, [
    status,
    linkedId,
    linkedJump,
    linkedRow,
    olderToCome,
    newerToCome,
    allRows,
    live,
    atMountedEnd,
    pinToBottom,
    revealJump,
    holdAt,
    recordAnchor,
    setFollowingState,
    showRowsAround,
    account,
    roomId,
    place,
    scrollRef,
    placedLinkRef,
    positionedRef,
    setPositioned,
    setHighlight,
    setReveal,
    contentRef,
    rangeRef,
    eventAnchorRef,
  ]);

  // The window's edges: a placeholder above and below the mounted rows while
  // there is more there, loaded or not. One coming into view grows the window
  // that way and drops what is far past the other edge; at the end of what
  // is loaded, it asks for more. The view keeps its place by the anchor row
  // (`restorePosition`).
  const getScrollElement = useCallback(() => scrollRef.current, [scrollRef]);
  const getItemElement = useCallback(
    (index: number) => {
      const row = allRowsRef.current[index];
      if (!row) return undefined;
      return (
        contentRef.current?.querySelector<HTMLElement>(
          `[data-item-id="${CSS.escape(row.item.id)}"]`
        ) ?? undefined
      );
    },
    [allRowsRef, contentRef]
  );
  // A window the user moved loads ahead as it nears the end of what is loaded
  // (the one a room opens with waits for the user to scroll, as before).
  const movedWindow = rowWindow?.params === params && !(live && following);
  useEffect(() => {
    if (!movedWindow || status !== 'ready' || !positionedRef.current) return;
    if (range.start <= PAGE_ROWS) loadOlder();
    if (allRows.length - range.end <= PAGE_ROWS) loadNewer();
  }, [movedWindow, status, range, allRows.length, loadOlder, loadNewer, positionedRef]);

  // Around an event, once it is placed, the window is what was loaded around
  // it: pages loaded later join only as the view nears them, and leave again.
  useEffect(() => {
    if (live || status !== 'ready' || !positionedRef.current) return;
    if (rowWindow?.params === params || allRows.length === 0) return;
    setRange({ start: 0, end: allRows.length });
  }, [live, status, rowWindow, params, allRows.length, setRange, positionedRef]);

  const { observeBackAnchor, observeFrontAnchor, check } = useVirtualPaginator({
    count: allRows.length,
    limit: PAGE_ROWS,
    range,
    onRangeChange: setRange,
    getScrollElement,
    getItemElement,
    onEnd: useCallback(
      (back: boolean) => {
        if (!positionedRef.current) return;
        if (back) loadOlder();
        else loadNewer();
      },
      [loadOlder, loadNewer, positionedRef]
    ),
    // Beside the place kept here, where that is not exact (WebKit on Linux).
    restoresScroll: !place.fromBottom && !takesRelativeMoves(),
    isLate: useCallback(() => place.late, [place]),
    isUnsure: useCallback(() => place.unsure, [place]),
  });
  useEffect(() => {
    place.onKnown = () => {
      handleScroll();
      check();
    };
  }, [place, handleScroll, check]);

  useInsertionEffect(() => {
    place.rowsBelow = allRows.length - range.end;
    place.brace();
  }, [place, rows, allRows.length, range.end]);

  const [painted, setPainted] = useState(false);
  useEffect(() => {
    // Without a connection nothing counts the room: the wait starts with it.
    if (!painted || counted || !synced || !syncCounting) return undefined;
    const timer = window.setTimeout(() => setCounted(true), COUNT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [painted, counted, synced, syncCounting, setCounted]);
  const paintedRef = useRef(false);
  const paintFrameRef = useRef<number>(undefined);
  const onPaintedRef = useRef(onPainted);
  useLayoutEffect(() => {
    onPaintedRef.current = onPainted;
  }, [onPainted]);
  const exposePositionedTimeline = useCallback(() => {
    const scroll = scrollRef.current;
    // A ready snapshot can still contain only loading placeholders.
    if (!scroll?.querySelector(TIMELINE_CONTENT)) return;
    onReady();
    if (paintedRef.current || paintFrameRef.current !== undefined) return;
    const isExposed = () => {
      if (scroll.hasAttribute('data-timeline-loading')) return false;
      const rect = scroll.getBoundingClientRect();
      // The room may still be sliding in from behind mobile navigation.
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || !scroll.contains(hit)) return false;
      return Array.from(scroll.querySelectorAll(TIMELINE_CONTENT)).some((element) => {
        const row = element.getBoundingClientRect();
        return row.height > 0 && row.bottom > rect.top && row.top < rect.bottom;
      });
    };
    // Two consecutive animation frames with the positioned timeline exposed
    // ensure its first visible paint happened before releasing read actions.
    let wasExposed = false;
    const afterPaint = () => {
      const exposed = isExposed();
      if (!wasExposed || !exposed) {
        wasExposed = exposed;
        paintFrameRef.current = requestAnimationFrame(afterPaint);
        return;
      }
      paintFrameRef.current = undefined;
      paintedRef.current = true;
      setPainted(true);
      onPaintedRef.current();
    };
    paintFrameRef.current = requestAnimationFrame(afterPaint);
  }, [onReady, scrollRef]);

  // What stands above and below the rows comes and goes without them, as an
  // answer that there is nothing older can come before the last messages.
  // What a placed view shows stays, whatever becomes of the stream behind it.
  const opened = status === 'ready' || positioned;
  const showPlaceholders = !opened || olderToCome || searching;
  const showNewerPlaceholder = opened && newerToCome;
  const showOlderFailed = showPlaceholders && opened && backFailedFor === params;

  // After every change to what is rendered, put the view back where it was: at
  // once, as a click can come before the next frame and goes to what is there.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || status !== 'ready') return;
    if (placeLinked()) {
      if (positionedRef.current) exposePositionedTimeline();
      return;
    }
    if (!positionedRef.current && (holdOpening || searching)) return;
    if (!positionedRef.current) {
      positionedRef.current = true;
      setPositioned(true);
      const divider = contentRef.current?.querySelector<HTMLElement>('[data-new-divider]');
      if (!placeNewest(scroll)) pinToBottom(scroll);
      const carried = liveHandoff?.highlight;
      if (carried && carried.until > performance.now()) {
        const item = items.find(
          (entry) => entry.kind === 'event' && entry.eventId === carried.eventId
        );
        if (item) setHighlight({ id: item.id, until: carried.until });
      }
      if (divider && !liveHandoff) {
        // Open on the first unread message when it is above the view.
        const top = divider.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        if (top < 0) {
          scroll.scrollTop += top - 8;
          setFollowingState(false);
        }
      }
      // The line is owed while the read marker's message is not loaded yet
      // (a homeserver that gives little history at first): it opens there
      // once that comes, below.
      lineOwedRef.current =
        !divider &&
        !liveHandoff &&
        (markerPending || (!!visit.divider && visit.divider.beforeId === undefined))
          ? { at: performance.now(), waitingForMarker: markerPending }
          : undefined;
      recordAnchor();
    } else {
      restorePosition();
      if (joinLiveAtEnd(scroll)) return;
      recordAnchor();
    }
    exposePositionedTimeline();
  }, [
    items,
    pinToBottom,
    rows,
    status,
    placeLinked,
    restorePosition,
    recordAnchor,
    setFollowingState,
    exposePositionedTimeline,
    holdOpening,
    searching,
    markerPending,
    joinLiveAtEnd,
    live,
    liveHandoff,
    placeNewest,
    visit,
    showPlaceholders,
    showNewerPlaceholder,
    showOlderFailed,
    scrollRef,
    positionedRef,
    setPositioned,
    contentRef,
    setHighlight,
  ]);

  useLayoutEffect(() => {
    place.release();
    place.settle();
  }, [place, rows, allRows.length, range.end]);

  // The handoff captures only the already positioned viewport. Keyed
  // teardown cancels this room's listeners, timers and pending UI actions.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    return () => {
      if (paintFrameRef.current !== undefined) cancelAnimationFrame(paintFrameRef.current);
      paintFrameRef.current = undefined;
      if (scroll && paintedRef.current) onHold(scroll);
      paintedRef.current = false;
      onClosed();
    };
  }, [onClosed, onHold, scrollRef]);

  const restoreAfterResize = useCallback(() => {
    if (placeLinked() || !positionedRef.current) return;
    noteUntold();
    restorePosition(true);
    const scroll = scrollRef.current;
    if (scroll && joinLiveAtEnd(scroll)) return;
    recordAnchor();
    scheduleMarkRead();
  }, [
    placeLinked,
    noteUntold,
    restorePosition,
    joinLiveAtEnd,
    recordAnchor,
    scheduleMarkRead,
    positionedRef,
    scrollRef,
  ]);

  // Images, previews and the composer change heights without a render here.
  useEffect(() => {
    const content = contentRef.current;
    const scroll = scrollRef.current;
    if (!content || !scroll || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(restoreAfterResize);
    observer.observe(content);
    observer.observe(scroll);
    const input = roomInputRef.current;
    if (input) observer.observe(input);
    // Nothing is observed while the app is in the background, where a phone
    // opens and closes the keyboard: the view is back at the bottom before
    // the scroll that this caused is told. Where it was put before says nothing
    // now: it can be as high as then, and the browser moved it in between.
    const onVisibility = () => {
      if (!followingRef.current) return;
      pinnedRef.current = undefined;
      restoreAfterResize();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [restoreAfterResize, roomInputRef, contentRef, followingRef, pinnedRef, scrollRef]);

  // A room that does not fill the view, or was opened near its top, loads
  // more without waiting for a scroll: also once it is placed, which can be
  // after its rows came (`holdOpening`). And once the messages of a page are
  // here, though none of them may show.
  const oldestEvent = olderPage.edge;
  const newestEvent = live ? undefined : newerPage.edge;
  useEffect(() => {
    if (status !== 'ready') return;
    if (rows.length === 0) {
      // Nothing to show yet, as in a thread nobody has opened before, or
      // around an event among others that show nothing: what there is has
      // to be asked for, on both sides of the event.
      loadOlder();
      loadNewer();
      return;
    }
    checkLoadOlder();
  }, [
    status,
    rows.length,
    loadingBack,
    positioned,
    loadRetry,
    oldestEvent,
    newestEvent,
    checkLoadOlder,
    loadOlder,
    loadNewer,
  ]);

  const handleJumpToLatest = useCallback(() => {
    if (!live) {
      onJump(undefined);
      return;
    }
    const scroll = scrollRef.current;
    eventAnchorRef.current = undefined;
    // A "New Messages" line still to be placed no longer moves the view.
    lineOwedRef.current = undefined;
    setFollowingState(true);
    setHighlight(undefined);
    // A message still looked for would take the view away from there.
    setManualSeek(undefined);
    place.halt();
    if (scroll) pinToBottom(scroll);
    // The event the address named has been left behind: also when this live
    // timeline took over from one around it (`liveHandoff`), which kept the
    // address while it was only scrolled to the newest messages.
    if (eventId || liveHandoff) onJump(undefined);
  }, [
    live,
    onJump,
    setFollowingState,
    pinToBottom,
    eventId,
    liveHandoff,
    place,
    scrollRef,
    eventAnchorRef,
    setHighlight,
    setManualSeek,
  ]);

  return {
    lineOwedRef,
    painted,
    paintedRef,
    observeBackAnchor,
    observeFrontAnchor,
    showPlaceholders,
    showNewerPlaceholder,
    showOlderFailed,
    restoreAfterResize,
    handleJumpToLatest,
  };
};
