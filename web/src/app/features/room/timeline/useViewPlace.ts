import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isMacWebKit, onTouchWebKit } from '../../../utils/user-agent';
import { timelineJump, watchTimelineScrollInput } from '../timelineJump';
import { RowPlace, TimelinePlace } from '../timelinePlace';
import { TimelineItem } from '../../../../backend/protocol.gen';
import { TimelineRow, rowForEvent } from '../timelineRows';
import {
  TimelineParams,
  LATEST_ROWS,
  wordsIn,
  BOTTOM_SLACK,
  SCROLL_INPUT_MS,
  TURN_BEGINS,
} from './shared';
import { TimelineWindow } from './useRowWindow';

type Props = {
  params: TimelineParams;
  items: ReadonlyArray<TimelineItem>;
  allRows: TimelineRow[];
  live: boolean;
  inThread: boolean;
  /** The event the timeline is around. */
  focusedEventId?: string;
  /** The event the address of the page names. */
  eventId?: string;
  win: TimelineWindow;
};

/** Where the view of a timeline is, and what puts it back there. */
export const useViewPlace = (props: Props) => {
  const { params, items, allRows, live, inThread, focusedEventId, eventId, win } = props;
  const { following, setFollowing, followingRef, setRowWindow, setFollowBack, setOpeningFill } =
    win;
  const { latestRows, rangeRef, rows, setRange } = win;

  // When the user last scrolled the timeline themselves (wheel, touch, its
  // scrollbar, keys pressed in it: what can move it), and where the view
  // last was at the bottom.
  const scrollInputAtRef = useRef(-Infinity);
  /** Whether that was a wheel turned down. */
  const wheeledDownRef = useRef(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [place] = useState(() => new TimelinePlace(onTouchWebKit(), isMacWebKit()));
  // Opening rows that do not fill the view: twice as many, before it is drawn.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !live || !following || latestRows >= LATEST_ROWS) return;
    if (rows.length < latestRows) return;
    const older = scroll.querySelector<HTMLElement>('[data-older-placeholders]');
    place.release();
    if (scroll.scrollHeight - (older?.offsetHeight ?? 0) > scroll.clientHeight) return;
    setOpeningFill({ params, rows: Math.min(LATEST_ROWS, latestRows * 2) });
  }, [rows, latestRows, live, following, params, place, setOpeningFill]);
  const contentRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!scrollRef.current || !contentRef.current) return undefined;
    return place.attach(scrollRef.current, contentRef.current);
  }, [place]);
  // The row at the top of the view and where it sits, kept so the view can be
  // put back after rows were added above it or changed their height.
  // The scroll position tells whether anybody has scrolled since.
  const anchorRef = useRef<{ id: string; scrollTop: number } & RowPlace>(undefined);
  const positionedRef = useRef(false);
  // The same, for what waits for the view to be placed: a room held back
  // while its count is decided (`holdOpening`) is placed later than it
  // rendered, and what asked for older events meanwhile was not heard.
  const [positioned, setPositioned] = useState(false);
  const placedLinkRef = useRef<string>(undefined);
  const eventAnchorRef = useRef<
    {
      id: string;
      scrollTop: number;
      /** `wordsIn` it, which stay where they are; without it the row's upper edge does. */
      words?: number;
      /** The view's height as the live timeline took over with room below. */
      viewThen?: number;
      /** Messages that came since lie below the view: they are still to be seen. */
      passed?: boolean;
    } & RowPlace
  >(undefined);
  // The message a jump went to, highlighted for a moment. Each jump is a new
  // value, so that its highlight lasts its own full time.
  const [highlight, setHighlight] = useState<{ id: string; until: number }>();
  const highlightId = highlight?.id;
  useEffect(() => {
    if (!highlight) return undefined;
    const timer = window.setTimeout(
      () => setHighlight((shown) => (shown === highlight ? undefined : shown)),
      Math.max(0, highlight.until - performance.now())
    );
    return () => window.clearTimeout(timer);
  }, [highlight]);
  type ManualJump = { route?: string; jump: ReturnType<typeof timelineJump> };
  const [reveal, setReveal] = useState<ManualJump>();
  const [manualSeek, setManualSeek] = useState<ManualJump>();
  const routeJump = useMemo(
    () => timelineJump(focusedEventId ?? eventId),
    [focusedEventId, eventId]
  );
  const revealJump = reveal?.route === eventId ? reveal?.jump : undefined;
  const linkedJump = revealJump ?? routeJump;
  const linkedId = linkedJump.target();
  const linkedRow = useMemo(
    () => (linkedId ? rowForEvent(items, allRows, linkedId) : undefined),
    [items, allRows, linkedId]
  );

  useLayoutEffect(() => {
    placedLinkRef.current = undefined;
    eventAnchorRef.current = undefined;
    setReveal(undefined);
    setManualSeek(undefined);
    setHighlight(undefined);
  }, [eventId]);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    return watchTimelineScrollInput(scroll, () => {
      eventAnchorRef.current = undefined;
      if (!contentRef.current?.querySelector('[data-item-id]')) return;
      routeJump.cancel();
      revealJump?.cancel();
      manualSeek?.jump.cancel();
      setReveal(undefined);
      setManualSeek(undefined);
    });
  }, [routeJump, revealJump, manualSeek]);

  // A scroll or a resize may bring the newest row into view: the room is read
  // then (`tryMarkAsRead`, set below), once the view has settled.
  const markReadCheckRef = useRef<() => void>(() => undefined);
  const markReadTimerRef = useRef<number>(undefined);
  const scheduleMarkRead = useCallback(() => {
    window.clearTimeout(markReadTimerRef.current);
    markReadTimerRef.current = window.setTimeout(() => markReadCheckRef.current(), 600);
  }, []);
  useLayoutEffect(() => () => window.clearTimeout(markReadTimerRef.current), []);

  const setFollowingState = useCallback(
    (value: boolean) => {
      const was = followingRef.current;
      followingRef.current = value;
      setFollowing(value);
      // Back at the newest message, the window is the newest rows again;
      // leaving it, the window stays on the rows it has, so that messages
      // arriving do not move or grow it under the user.
      if (value && !was) {
        setRowWindow(undefined);
        setFollowBack(undefined);
      }
      if (!value && was) setRange(rangeRef.current);
    },
    [setRange, followingRef, rangeRef, setFollowBack, setFollowing, setRowWindow]
  );

  // Where the view was last put at, or found at, the bottom, and its height then.
  const pinnedRef = useRef<{ top: number; height: number; view: number }>(undefined);
  // By how much the rows got shorter, and when, as the view followed the end.
  const shorterRef = useRef<{ by: number; at: number }>(undefined);
  const notePinned = useCallback((scroll: HTMLElement) => {
    const by = pinnedRef.current ? pinnedRef.current.height - scroll.scrollHeight : 0;
    if (by > 0) shorterRef.current = { by, at: performance.now() };
    pinnedRef.current = {
      top: scroll.scrollTop,
      height: scroll.scrollHeight,
      view: scroll.clientHeight,
    };
  }, []);
  const pinToBottom = useCallback(
    (scroll: HTMLElement, keepsScroll = false) => {
      place.toEnd(keepsScroll);
      notePinned(scroll);
    },
    [notePinned, place]
  );

  // The address that named an event names the room alone again (the room's
  // own link, Jump to Latest): the live timeline is at its newest message,
  // as v1.9.3 built it anew there.
  const previousEventIdRef = useRef(eventId);
  useLayoutEffect(() => {
    const previous = previousEventIdRef.current;
    previousEventIdRef.current = eventId;
    if (!previous || eventId || !live || inThread) return;
    eventAnchorRef.current = undefined;
    setFollowingState(true);
    const scroll = scrollRef.current;
    if (scroll) pinToBottom(scroll);
  }, [eventId, live, inThread, setFollowingState, pinToBottom]);

  const recordAnchor = useCallback(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    if (!scroll || !content) return;
    if (place.late && anchorRef.current) {
      const kept = content.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(anchorRef.current.id)}"]`
      );
      if (kept) {
        anchorRef.current.laid = place.of(kept).laid;
        return;
      }
    }
    const { top } = scroll.getBoundingClientRect();
    const elements = content.querySelectorAll<HTMLElement>('[data-item-id]');
    // The rows are in order, so the first one that reaches into the view is
    // found by halving.
    let low = 0;
    let high = elements.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (elements[middle].getBoundingClientRect().bottom > top) {
        found = middle;
        high = middle - 1;
      } else {
        low = middle + 1;
      }
    }
    if (found < 0) {
      anchorRef.current = undefined;
      return;
    }
    const element = elements[found];
    const id = element.getAttribute('data-item-id');
    anchorRef.current = id ? { id, scrollTop: scroll.scrollTop, ...place.of(element) } : undefined;
  }, [place]);

  // Nobody scrolled there: what was noted holds, at another position.
  useLayoutEffect(() => {
    place.onSettled = (from, to) => {
      [anchorRef, eventAnchorRef].forEach((ref) => {
        const noted = ref.current;
        if (!noted || Math.abs(noted.scrollTop - from) >= 1) return;
        noted.up += noted.scrollTop - to;
        noted.scrollTop = to;
      });
    };
    return () => {
      place.onSettled = undefined;
    };
  }, [place]);

  /**
   * Notes the place anew where the view was scrolled and the browser is still to
   * tell of it, before rows or sizes that changed put it back to the one noted:
   * a row the page brought into view would go out of it again.
   */
  const noteUntold = useCallback(() => {
    const scroll = scrollRef.current;
    const noted = (eventAnchorRef.current ?? anchorRef.current)?.scrollTop;
    if (!scroll || noted === undefined || !positionedRef.current) return;
    if (followingRef.current || place.late || place.unsure) return;
    const at = scroll.scrollTop;
    if (Math.abs(at - noted) < 1) return;
    // Rows that got shorter end before it: the browser cut it off there.
    const end = scroll.scrollHeight - scroll.clientHeight;
    if (Math.abs(noted) > end + 1 && Math.abs(at) >= end - 1) return;
    eventAnchorRef.current = undefined;
    recordAnchor();
  }, [followingRef, place, recordAnchor]);

  const restoreRef = useRef<() => void>(undefined);
  const turnTimerRef = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(turnTimerRef.current), []);
  /**
   * The user moved the view up by next to nothing, and the room is still
   * followed: unless they go on, it is back at its end once their turn is over.
   */
  const awaitTurn = useCallback(() => {
    const wait = () => {
      window.clearTimeout(turnTimerRef.current);
      const past = performance.now() - scrollInputAtRef.current;
      if (past <= SCROLL_INPUT_MS) {
        turnTimerRef.current = window.setTimeout(wait, SCROLL_INPUT_MS - past + 1);
        return;
      }
      const top = scrollRef.current?.scrollTop;
      // Further up, the browser is still to tell of it.
      if (!followingRef.current || top === undefined) return;
      if (pinnedRef.current && top <= pinnedRef.current.top - TURN_BEGINS) return;
      pinnedRef.current = undefined;
      restoreRef.current?.();
    };
    wait();
  }, [followingRef]);

  const newerToComeRef = useRef(false);
  const restorePosition = useCallback(
    (resized = false) => {
      const scroll = scrollRef.current;
      const content = contentRef.current;
      if (!scroll || !content) return;
      if (followingRef.current) {
        // Counted from the bottom the view stays there by itself, and a finger
        // that begins to move it is not to be held up.
        // Nor is a turn of the wheel up, which the browser can have begun before
        // it tells the page.
        const scrolls = performance.now() - scrollInputAtRef.current <= SCROLL_INPUT_MS;
        const wheeledDown = wheeledDownRef.current && scrolls;
        // Moved up since it was last at the end, by the user or to show a message:
        // the scroll the browser is still to tell of says whether it goes on. Rows
        // that got shorter leave it at their end. Neither a wheel turned down nor a
        // position WebKit tells late (`place.late`) is a move up.
        const pinned = pinnedRef.current;
        // A turn of the wheel can begin with a single pixel, and would end there if the
        // view was put back. Else so little is a matter of rounding.
        const least = scrolls ? 0 : 1;
        const movedUp =
          !wheeledDown &&
          !place.fromBottom &&
          !place.late &&
          !!pinned &&
          scroll.clientHeight === pinned.view &&
          scroll.scrollTop <
            Math.min(pinned.top, scroll.scrollHeight - scroll.clientHeight) - least;
        if (movedUp) return;
        if (!(place.fromBottom && place.moving)) pinToBottom(scroll, !wheeledDown && !place.unsure);
        return;
      }
      const eventAnchor = eventAnchorRef.current;
      const anchor = eventAnchor ?? anchorRef.current;
      if (!anchor) return;
      const element = content.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(anchor.id)}"]`
      );
      if (!element) return;
      if (eventAnchor) {
        // The message before it may be its sender's as well, and take the name
        // and picture over: its words stay where they are.
        const words = wordsIn(element);
        if (eventAnchor.words !== undefined && words !== undefined) {
          eventAnchor.top += eventAnchor.words - words;
          eventAnchor.laid += eventAnchor.words - words;
          eventAnchor.words = words;
        }
      }
      // A resize can make the original offset fall below the viewport.
      const desiredTop = eventAnchor
        ? Math.min(anchor.top, Math.max(0, scroll.clientHeight - element.offsetHeight))
        : anchor.top;
      const shift = place.movedSince(anchor, element) + anchor.top - desiredTop;
      if (Math.abs(shift) >= 1) place.moveBack(shift);
      if (!eventAnchor) place.trimRoom();
      if (eventAnchor) {
        // What stands around it came or went, or is still to come. A view that got
        // taller at the end of the rows shows more of those above instead. The live
        // timeline makes no room below its newest row, it only takes it over.
        if (!place.unsure && !place.moving) {
          let below = Infinity;
          if (!newerToComeRef.current && live && place.roomBelow === 0) below = 0;
          else if (!newerToComeRef.current && resized) below = place.roomBelow;
          place.putAt(element, desiredTop, Infinity, below);
          // Messages that come as the view gets shorter are below the one held.
          const heldEnd = scroll.clientHeight - desiredTop - element.offsetHeight;
          const end = eventAnchor.passed ? place.aboveEnd() : Math.min(place.aboveEnd(), heldEnd);
          if (
            eventAnchor.viewThen !== undefined &&
            scroll.clientHeight < eventAnchor.viewThen &&
            place.roomBelow === 0 &&
            !newerToComeRef.current &&
            end < BOTTOM_SLACK
          ) {
            // The view got shorter, as a phone's keyboard opened, and has the newest
            // message at its end: it follows the room from here.
            eventAnchorRef.current = undefined;
            setFollowingState(true);
            pinToBottom(scroll);
            return;
          }
          const { top } = place.of(element);
          if (resized && top - desiredTop >= 1) eventAnchor.top = top;
        }
        eventAnchor.passed = place.aboveEnd() >= BOTTOM_SLACK;
        eventAnchor.scrollTop = scroll.scrollTop;
        const now = place.of(element);
        eventAnchor.laid = now.laid + anchor.top - desiredTop;
        eventAnchor.up = now.up;
      }
    },
    [live, pinToBottom, place, setFollowingState, followingRef]
  );
  useLayoutEffect(() => {
    restoreRef.current = restorePosition;
  }, [restorePosition]);

  return {
    scrollRef,
    contentRef,
    place,
    anchorRef,
    eventAnchorRef,
    positionedRef,
    positioned,
    setPositioned,
    placedLinkRef,
    highlight,
    setHighlight,
    highlightId,
    revealJump,
    setReveal,
    manualSeek,
    setManualSeek,
    routeJump,
    linkedJump,
    linkedId,
    linkedRow,
    markReadCheckRef,
    scheduleMarkRead,
    setFollowingState,
    pinnedRef,
    shorterRef,
    notePinned,
    pinToBottom,
    recordAnchor,
    noteUntold,
    awaitTurn,
    restorePosition,
    newerToComeRef,
    scrollInputAtRef,
    wheeledDownRef,
  };
};

export type TimelineView = ReturnType<typeof useViewPlace>;
