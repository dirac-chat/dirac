import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { markScrolling } from '../markScrolling';
import { watchTimelineScrollInput } from '../timelineJump';
import { RoomSummary, TimelineItem } from '../../../../backend/protocol.gen';
import { useCommand } from '../../../../backend/hooks';
import { LoadFailure, loadFailure, loadWaiting, MOST_TIMER_MS } from '../timelineLoadRetry';
import { useEdgeReached } from '../useEdgeReached';
import { usePageAwaited } from '../pageAwaited';
import { TimelineRow } from '../timelineRows';
import { GAP_AFTER } from './gapId';
import { TimelineParams, PAGE_ROWS } from './shared';
import { TimelineWindow } from './useRowWindow';
import { TimelineView } from './useViewPlace';

/** How close to the top, in pixels, loading older events starts. */
const LOAD_MORE_DISTANCE = 600;
/** How close to the bottom, in pixels, loading newer events starts. */
const LOAD_NEWER_DISTANCE = 600;
/** How long messages after a linked one are waited for that the room is known to have. */
const NEWER_WAIT_MS = 10_000;

type Props = {
  command: ReturnType<typeof useCommand>;
  room: RoomSummary;
  params: TimelineParams;
  items: ReadonlyArray<TimelineItem>;
  allRows: TimelineRow[];
  live: boolean;
  /** There is nothing older than what is loaded, as was answered. */
  atStart: boolean;
  /** The same once it is here. */
  startShown: boolean;
  askOldest: () => () => void;
  isOldestKnown: () => boolean;
  syncCounting: boolean;
  win: TimelineWindow;
  viewPlace: TimelineView;
};

/** Asks for older and newer messages, and for those missing in between. */
export const useTimelinePages = (props: Props) => {
  const { command, room, params, items, allRows, live, atStart, startShown } = props;
  const { askOldest, isOldestKnown, syncCounting, win, viewPlace } = props;
  const { allRowsRef, range, rangeRef } = win;
  const { scrollRef, contentRef, place, positionedRef, newerToComeRef } = viewPlace;
  const { scrollInputAtRef, wheeledDownRef } = viewPlace;

  // Older events, once the window is within a page of the oldest loaded row:
  // a request for more, so that they are there before the view needs them.
  // What arrives joins the window as the view nears it.
  const [loadingBack, setLoadingBack] = useState(false);
  const loadingBackRef = useRef(false);
  const atStartRef = useRef(atStart);
  atStartRef.current = atStart;

  // A load that failed is not asked again by itself before its wait
  // (`loadFailure`) is over: what asks for more (the view not
  // filled, the end of the window near) asks again as soon as the last
  // request ends, and would otherwise ask the homeserver without pause
  // while it refuses. The user scrolling, new rows, or the connection coming
  // back end the wait. What is shown stays; older events that failed say so
  // above it (`backFailedFor`).
  const backFailureRef = useRef<LoadFailure<typeof params>>(undefined);
  const forwardFailureRef = useRef<LoadFailure<typeof params>>(undefined);
  const [backFailedFor, setBackFailedFor] = useState<typeof params>();
  // Bumped when a wait is over, so that what asks for more asks again.
  const [loadRetry, setLoadRetry] = useState(0);
  const retryTimersRef = useRef<{ back?: number; forward?: number }>({});
  useEffect(
    () => () => {
      window.clearTimeout(retryTimersRef.current.back);
      window.clearTimeout(retryTimersRef.current.forward);
    },
    []
  );
  const loadWaits = useCallback(
    (failure: LoadFailure<typeof params> | undefined) =>
      loadWaiting(
        failure,
        params,
        allRowsRef.current.length,
        scrollInputAtRef.current,
        performance.now()
      ),
    [params, allRowsRef, scrollInputAtRef]
  );
  const failed = useCallback(
    (direction: 'back' | 'forward', error: unknown) => {
      const failureRef = direction === 'back' ? backFailureRef : forwardFailureRef;
      const last = failureRef.current?.params === params ? failureRef.current : undefined;
      const failure = loadFailure(
        params,
        error,
        last,
        allRowsRef.current.length,
        performance.now()
      );
      failureRef.current = failure;
      const timers = retryTimersRef.current;
      window.clearTimeout(timers[direction]);
      timers[direction] = window.setTimeout(
        () => setLoadRetry((count) => count + 1),
        Math.min(failure.until - failure.at, MOST_TIMER_MS)
      );
    },
    [params, allRowsRef]
  );

  // Once a page was answered nothing is asked for by itself on that side until
  // its messages are here: until then the rows from before would be counted.
  const lookAgain = useCallback(() => setLoadRetry((count) => count + 1), []);
  const olderPage = usePageAwaited(params, items, 1, lookAgain);
  const { ask: askOlderPage, isAwaited: isOlderAwaited } = olderPage;
  const newerPage = usePageAwaited(params, items, -1, lookAgain);
  const { ask: askNewerPage, isAwaited: isNewerAwaited } = newerPage;

  // A seek for an event further back (`force`) loads older events wherever
  // the window is.
  const loadOlder = useCallback(
    (force?: boolean) => {
      if (!force && rangeRef.current.start > PAGE_ROWS) return;
      if (!force && isOlderAwaited(scrollInputAtRef.current)) return;
      if (atStartRef.current || isOldestKnown() || loadingBackRef.current) return;
      if (loadWaits(backFailureRef.current)) return;
      loadingBackRef.current = true;
      setLoadingBack(true);
      const noteStart = askOldest();
      const noteAnswer = askOlderPage();
      command('timeline.paginate', { ...params, dir: 'back', count: PAGE_ROWS })
        .then(({ reachedEnd }) => {
          backFailureRef.current = undefined;
          setBackFailedFor(undefined);
          noteAnswer();
          if (reachedEnd) noteStart();
        })
        .catch((error) => {
          console.error('[RoomTimeline] Failed to load older events:', error);
          failed('back', error);
          setBackFailedFor(params);
        })
        .finally(() => {
          loadingBackRef.current = false;
          setLoadingBack(false);
        });
    },
    [
      command,
      params,
      loadWaits,
      failed,
      askOldest,
      isOldestKnown,
      askOlderPage,
      isOlderAwaited,
      rangeRef,
      scrollInputAtRef,
    ]
  );
  // The user asks for them again (`backFailedFor`): no wait.
  const retryOlder = useCallback(() => {
    backFailureRef.current = undefined;
    loadOlder(true);
  }, [loadOlder]);

  // Messages missing between two rows (`gapBefore`), or below the last one of
  // a thread (`gapAfter`), after a sync that left a gap the open room kept its
  // rows around. A gap loads as it nears the
  // view, as older messages do at the top, so no click is needed: what comes
  // in joins between the rows around it, above the row after the gap, and the
  // view keeps its place by the anchor row (`restorePosition`). While some are
  // still missing the gap moves up to the first of them, and loads again if
  // it is still near. A failed load waits for a click on the gap.
  const gapLoadingRef = useRef(new Set<string>());
  const gapFailedRef = useRef(new Set<string>());
  const [gapLoading, setGapLoading] = useState<ReadonlySet<string>>(() => new Set());
  const [gapFailed, setGapFailed] = useState<ReadonlySet<string>>(() => new Set());
  const gapObserverRef = useRef<IntersectionObserver>(undefined);
  const fillGap = useCallback(
    (gapId: string, retry?: boolean) => {
      if (gapLoadingRef.current.has(gapId)) return;
      if (!retry && gapFailedRef.current.has(gapId)) return;
      gapLoadingRef.current.add(gapId);
      setGapLoading(new Set(gapLoadingRef.current));
      if (gapFailedRef.current.delete(gapId)) setGapFailed(new Set(gapFailedRef.current));
      const after = gapId.startsWith(GAP_AFTER);
      command('timeline.fillGap', {
        ...params,
        eventId: after ? gapId.slice(GAP_AFTER.length) : gapId,
        after,
        count: PAGE_ROWS,
      })
        .catch((error) => {
          console.error('[RoomTimeline] Failed to load missing messages:', error);
          gapFailedRef.current.add(gapId);
          setGapFailed(new Set(gapFailedRef.current));
        })
        .finally(() => {
          gapLoadingRef.current.delete(gapId);
          setGapLoading(new Set(gapLoadingRef.current));
          // Still before the same row (the homeserver sent nothing new):
          // asked again while it is near the view.
          const watcher = gapObserverRef.current;
          const element = contentRef.current?.querySelector<HTMLElement>(
            `[data-timeline-gap="${CSS.escape(gapId)}"]`
          );
          if (watcher && element && !gapFailedRef.current.has(gapId)) {
            watcher.unobserve(element);
            watcher.observe(element);
          }
        });
    },
    [command, params, contentRef]
  );
  const fillGapRef = useRef(fillGap);
  fillGapRef.current = fillGap;
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return undefined;
    const watcher = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const gapId = (entry.target as HTMLElement).dataset.timelineGap;
          if (entry.isIntersecting && gapId) fillGapRef.current(gapId);
        });
      },
      { root, rootMargin: `${LOAD_MORE_DISTANCE}px 0px` }
    );
    gapObserverRef.current = watcher;
    root
      .querySelectorAll<HTMLElement>('[data-timeline-gap]')
      .forEach((element) => watcher.observe(element));
    return () => {
      watcher.disconnect();
      gapObserverRef.current = undefined;
    };
  }, [scrollRef]);
  const retryGap = useCallback((gapId: string) => fillGap(gapId, true), [fillGap]);

  // Newer events, which only a timeline around an event lacks.
  // Where the room is known to have a newer one than are here, they are waited
  // for longer: without them this would be the end of the room, where the live
  // timeline takes over, and the message of the address would be left for it.
  const { latest } = room;
  const newerKnown = useMemo(() => {
    if (live || !latest || latest.local) return false;
    return !items.some(
      (item) => item.kind === 'event' && (item.eventId === latest.eventId || item.ts > latest.ts)
    );
  }, [live, latest, items]);
  const newerSide = useEdgeReached(params, items, -1, newerKnown ? NEWER_WAIT_MS : undefined);
  const { ask: askNewest, isAnswered: isNewestKnown } = newerSide;
  const atEnd = live || newerSide.joined;
  // Whether more rows stand above and below the mounted ones.
  const olderToCome = range.start > 0 || !startShown;
  const newerToCome = range.end < allRows.length || !atEnd;
  newerToComeRef.current = newerToCome;
  const loadingForwardRef = useRef<typeof params>(undefined);

  const loadNewer = useCallback(() => {
    if (rangeRef.current.end < allRowsRef.current.length - PAGE_ROWS) return;
    if (live || isNewestKnown() || loadingForwardRef.current === params) return;
    if (loadWaits(forwardFailureRef.current)) return;
    if (isNewerAwaited(scrollInputAtRef.current)) return;
    loadingForwardRef.current = params;
    const noteEnd = askNewest();
    const noteAnswer = askNewerPage();
    command('timeline.paginate', { ...params, dir: 'forward', count: PAGE_ROWS })
      .then(({ reachedEnd }) => {
        forwardFailureRef.current = undefined;
        noteAnswer();
        if (reachedEnd && loadingForwardRef.current === params) noteEnd();
      })
      .catch((error) => {
        console.error('[RoomTimeline] Failed to load newer events:', error);
        failed('forward', error);
      })
      .finally(() => {
        if (loadingForwardRef.current === params) loadingForwardRef.current = undefined;
      });
  }, [
    live,
    command,
    params,
    loadWaits,
    failed,
    askNewest,
    isNewestKnown,
    askNewerPage,
    isNewerAwaited,
    rangeRef,
    allRowsRef,
    scrollInputAtRef,
  ]);

  const checkLoadOlder = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll || !positionedRef.current || place.late) return;
    if (place.belowStart() < LOAD_MORE_DISTANCE) loadOlder();
    if (place.aboveEnd() < LOAD_NEWER_DISTANCE) loadNewer();
  }, [loadOlder, loadNewer, place, scrollRef, positionedRef]);

  const checkLoadOlderRef = useRef(checkLoadOlder);
  checkLoadOlderRef.current = checkLoadOlder;
  // The connection back after a load failed: no more waiting.
  useEffect(() => {
    if (!syncCounting) return;
    const back = backFailureRef.current;
    const forward = forwardFailureRef.current;
    if (!back && !forward) return;
    if (back) back.until = 0;
    if (forward) forward.until = 0;
    setLoadRetry((count) => count + 1);
  }, [syncCounting]);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    return watchTimelineScrollInput(scroll, (event) => {
      scrollInputAtRef.current = performance.now();
      wheeledDownRef.current = event.type === 'wheel' && (event as WheelEvent).deltaY > 0;
      // At the very top or bottom a scroll moves nothing, and nothing else
      // asks again for what failed to load, or for the page after one that has
      // brought nothing yet.
      const waits =
        backFailureRef.current ||
        forwardFailureRef.current ||
        isOlderAwaited(-Infinity) ||
        isNewerAwaited(-Infinity);
      if (waits) checkLoadOlderRef.current();
    });
  }, [place, isOlderAwaited, isNewerAwaited, scrollRef, scrollInputAtRef, wheeledDownRef]);

  useEffect(() => {
    const scroll = scrollRef.current;
    return scroll ? markScrolling(scroll) : undefined;
  }, [place, scrollRef]);

  return {
    loadingBack,
    loadRetry,
    backFailedFor,
    olderPage,
    newerPage,
    isOlderAwaited,
    loadOlder,
    retryOlder,
    loadNewer,
    gapLoading,
    gapFailed,
    gapObserverRef,
    retryGap,
    atEnd,
    olderToCome,
    newerToCome,
    checkLoadOlder,
  };
};

export type TimelinePages = ReturnType<typeof useTimelinePages>;
