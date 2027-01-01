import {
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useDocumentFocusChange } from '../../../hooks/useDocumentFocusChange';
import { onPageCover } from '../../../utils/pageCover';
import { markAsReadFailure, roomSetKey } from '../../../utils/markRoomsRead';
import { ReadFailuresContext } from '../NoticeToasts';
import { diagnostics } from '../../../utils/diagnostics';
import { onUserReturn, userAtWindow } from '../../../utils/userAtWindow';
import {
  coverProbes,
  rowEndInView,
  SeenRead,
  SeenReads,
  TimedRead,
  withRead,
} from '../timelineRead';
import { RoomDetails, RoomSummary, TimelineItem } from '../../../../backend/protocol.gen';
import { useCommand, useStreamStatus } from '../../../../backend/hooks';
import {
  DividerBoundary,
  RoomVisit,
  dividerKey,
  sameDivider,
  isShown,
  readMarkerIndex,
} from '../timelineRows';
import { OwnReads, onlyOwnSince } from '../ownReads';
import { watchTimelineScrollInput } from '../timelineJump';
import { wasCancelled } from '../../../utils/quietRetry';
import { isSought } from './openingSearch';
import { TimelineParams, BOTTOM_SLACK } from './shared';
import { useNewMessagesLine } from './useNewMessagesLine';
import { TimelineWindow } from './useRowWindow';
import { useTimelineOpening } from './useTimelineOpening';
import { TimelinePages } from './useTimelinePages';
import { TimelineView } from './useViewPlace';

// Let opening history settle before allowing the automatic read receipt.
const UNREAD_LOOK_DELAY = 800;
/** How long a room is on screen before it is read. */
const OPENING_READ_MS = 600;
/** How soon a covered timeline is looked at again, at first and at most. */
const COVERED_LOOK_MS = 600;
const COVERED_LOOK_MAX_MS = 5000;

// The place reading stopped that the user was already offered, by sign-in
// and room: it
// is not offered again when the room's timeline is built anew.
const dismissedUnread = new Map<string, string>();

type Props = {
  command: ReturnType<typeof useCommand>;
  room: RoomSummary;
  details: RoomDetails;
  params: TimelineParams;
  items: ReadonlyArray<TimelineItem>;
  status: ReturnType<typeof useStreamStatus>;
  live: boolean;
  inThread: boolean;
  visit: RoomVisit;
  /** Under which an offer to go to the unread messages is remembered once it was refused. */
  dismissKey: string;
  hideActivity: boolean;
  hideMembershipEvents: boolean;
  hideNickAvatarEvents: boolean;
  itemsRef: RefObject<ReadonlyArray<TimelineItem>>;
  unreadLine: ReturnType<typeof useNewMessagesLine>;
  win: TimelineWindow;
  viewPlace: TimelineView;
  pages: TimelinePages;
  opening: ReturnType<typeof useTimelineOpening>;
};

/**
 * Reads the room, or the thread, as its newest message is seen, takes the line
 * above new messages away, and offers to go to where reading stopped.
 */
export const useTimelineReading = (props: Props) => {
  const { command, room, details, params, items, status, live, inThread, visit } = props;
  const { dismissKey, hideActivity, hideMembershipEvents, hideNickAvatarEvents } = props;
  const { itemsRef, unreadLine, win, viewPlace, pages, opening } = props;
  const { roomId, focus, showHidden } = params;
  const { counted, mainTimeline, markerPending, markerPendingRef } = unreadLine;
  const { visitDivider, setVisitDivider } = unreadLine;
  const { allRowsRef, following, followingRef, rangeRef, rows } = win;
  const { contentRef, markReadCheckRef, place, recordAnchor, scrollInputAtRef } = viewPlace;
  const { scrollRef, setFollowingState, manualSeek, routeJump, placedLinkRef } = viewPlace;
  const { scheduleMarkRead } = viewPlace;
  const { loadingBack } = pages;
  const { lineOwedRef, painted, paintedRef } = opening;

  const latestEventId = useMemo(() => {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const entry = items[index];
      if (entry.kind === 'event' && entry.eventId) return entry.eventId;
    }
    return undefined;
  }, [items]);
  // The room shows as unread, or, muted, still holds unread messages: a muted
  // room is read as any other.
  const hasUnread = room.unread.dot || room.unread.messages > 0 || room.unread.markedUnread;
  const markedRef = useRef<string>(undefined);
  const hasUnreadRef = useRef(hasUnread);
  hasUnreadRef.current = hasUnread;
  const { provisional } = room.unread;
  // Until the room's count was known once, what it opens with is not decided,
  // and the room is not read (`counted`).
  const countedRef = useRef(counted);
  countedRef.current = counted;

  // Where reading stopped, when the room opens with unread messages and that
  // place is more than a screen above what is shown: the user is offered to
  // go there, and the room is not marked as read behind their back.
  const [unreadTarget, setUnreadTarget] = useState<string>();
  const unreadTargetRef = useRef<string>(undefined);
  unreadTargetRef.current = unreadTarget;
  // Whether it has been decided to make the offer or not. Until then the
  // room is not marked as read either.
  const [unreadLooked, setUnreadLooked] = useState(false);
  const unreadLookedRef = useRef(false);
  // The opening's line, placed once the history it goes in came: the room
  // opens on it as if it had been there, unless the user has scrolled since
  // or the room already settled what it offers. When placement itself
  // was pending, open at the settled line even if it is far above the
  // receipt. For older history loaded later, keep the usual distance limit.
  useLayoutEffect(() => {
    const owed = lineOwedRef.current;
    const scroll = scrollRef.current;
    if (!owed || !scroll || !visitDivider?.beforeId) return;
    if (scrollInputAtRef.current > owed.at || unreadLookedRef.current) {
      lineOwedRef.current = undefined;
      return;
    }
    const line = contentRef.current?.querySelector<HTMLElement>('[data-new-divider]');
    if (!line) return;
    lineOwedRef.current = undefined;
    const view = scroll.getBoundingClientRect();
    const box = line.getBoundingClientRect();
    const top = box.top - view.top;
    if (top < 0 && (owed.waitingForMarker || box.bottom > view.top - view.height)) {
      scroll.scrollTop += top - 8;
      setFollowingState(false);
      recordAnchor();
    }
  }, [
    visitDivider,
    rows,
    setFollowingState,
    recordAnchor,
    lineOwedRef,
    scrollRef,
    scrollInputAtRef,
    contentRef,
  ]);

  const { fullyReadEventId } = details;
  const fullyReadEventIdRef = useRef(fullyReadEventId);
  fullyReadEventIdRef.current = fullyReadEventId;
  // `lookAtNewest`, set below.
  const newestSeenRef = useRef<() => boolean>(() => false);
  /** Whether the row of an event is on screen, or less than a screen above. */
  const rowNear = useCallback(
    (targetId: string): boolean => {
      const scroll = scrollRef.current;
      const item = itemsRef.current.find(
        (entry) => entry.kind === 'event' && entry.eventId === targetId
      );
      if (!scroll || !item) return false;
      const element = contentRef.current?.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(item.id)}"]`
      );
      if (!element) return false;
      const view = scroll.getBoundingClientRect();
      return element.getBoundingClientRect().bottom > view.top - view.height;
    },
    [contentRef, itemsRef, scrollRef]
  );
  useEffect(() => {
    if (
      !painted ||
      focus.t !== 'live' ||
      status !== 'ready' ||
      !counted ||
      markerPending ||
      unreadLookedRef.current
    )
      return undefined;
    // The first snapshot can leave the marker just outside the loaded page.
    // Wait for the opening history changes to settle before looking for it.
    const timer = window.setTimeout(() => {
      unreadLookedRef.current = true;
      setUnreadLooked(true);
      if (!hasUnreadRef.current || !fullyReadEventId) return;
      if (dismissedUnread.get(dismissKey) === fullyReadEventId) return;
      // A room that shows its newest message, in a focused window, is read
      // (as in v1.9.3): there is nothing to offer then.
      if (newestSeenRef.current()) return;
      if (!rowNear(fullyReadEventId)) setUnreadTarget(fullyReadEventId);
    }, UNREAD_LOOK_DELAY);
    return () => window.clearTimeout(timer);
  }, [
    painted,
    focus,
    status,
    items.length,
    loadingBack,
    markerPending,
    fullyReadEventId,
    dismissKey,
    rowNear,
    counted,
  ]);
  const dismissUnreadTarget = useCallback(() => {
    if (!paintedRef.current) return;
    if (unreadTargetRef.current) dismissedUnread.set(dismissKey, unreadTargetRef.current);
    setUnreadTarget(undefined);
  }, [dismissKey, paintedRef]);
  // Scrolling up to the place by hand ends the offer as well.
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !unreadTarget) return undefined;
    const onScroll = () => {
      if (rowNear(unreadTarget)) dismissUnreadTarget();
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => scroll.removeEventListener('scroll', onScroll);
  }, [unreadTarget, rowNear, dismissUnreadTarget, scrollRef]);

  // The read marker is above an event of the timeline.
  const markerBehindRef = useRef(false);
  markerBehindRef.current = useMemo(() => {
    const marker = readMarkerIndex(items);
    return marker >= 0 && items.slice(marker + 1).some((entry) => entry.kind === 'event');
  }, [items]);

  const latestEventIdRef = useRef(latestEventId);
  latestEventIdRef.current = latestEventId;

  // Messages from others that come while the user is not looking (the window
  // is in the background, or the view is away from the newest message) get
  // the line above the first of them, as in v1.9.3: when the visit has none,
  // or, in the background, when the room was read since it was taken.
  // Messages that come while the user looks at the room get no line.
  const newestItemRef = useRef<string>(undefined);
  useEffect(() => {
    if (!mainTimeline || visitDivider === undefined) return;
    let newest: TimelineItem | undefined;
    for (let index = items.length - 1; !newest && index >= 0; index -= 1) {
      if (items[index].kind === 'event') newest = items[index];
    }
    const before = newestItemRef.current;
    newestItemRef.current = newest?.id;
    if (!newest || before === undefined || before === newest.id) return;
    const inUse = document.visibilityState === 'visible' && document.hasFocus();
    if (inUse && followingRef.current) return;
    if (visitDivider !== null && (inUse || !visit.readSinceDivider)) return;
    const from = items.findIndex((entry) => entry.kind === 'event' && entry.id === before);
    // The newest item before is gone: the timeline was replaced, not added to.
    if (from < 0) return;
    const options = { showHidden, hideMembershipEvents, hideNickAvatarEvents };
    const first = items
      .slice(from + 1)
      .find(
        (entry) =>
          entry.kind === 'event' &&
          !entry.isOwn &&
          entry.body.t !== 'pollEnd' &&
          isShown(entry, options)
      );
    if (!first) return;
    const next = { beforeId: dividerKey(first) };
    // eslint-disable-next-line no-param-reassign
    visit.divider = next;
    // eslint-disable-next-line no-param-reassign
    visit.readSinceDivider = false;
    setVisitDivider(next);
  }, [
    mainTimeline,
    visitDivider,
    visit,
    items,
    showHidden,
    hideMembershipEvents,
    hideNickAvatarEvents,
    followingRef,
    setVisitDivider,
  ]);
  // Whether a message further back in the thread is still looked for.
  const seeksRef = useRef<() => boolean>(() => false);
  seeksRef.current = () => {
    if (!inThread) return false;
    const linked = routeJump.target();
    return isSought(
      [manualSeek?.jump.target(), linked === placedLinkRef.current ? undefined : linked],
      itemsRef.current
    );
  };
  // Scrolling ends that, also where it moves nothing: the end is seen then.
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !inThread) return undefined;
    return watchTimelineScrollInput(scroll, () => {
      if (markedRef.current !== latestEventIdRef.current) scheduleMarkRead();
    });
  }, [inThread, scrollRef, scheduleMarkRead]);
  /**
   * Whether the user sees the room's newest message now: the live timeline
   * is at its bottom, its newest row that shows anything is in view to its
   * end, nothing is over that row (a dialog, the image viewer, a sheet, the
   * phone's room list, the previous room's frame, a loading state), and the
   * window has focus and somebody at it. `covered` means only something over it is missing.
   */
  // What the last look missed, for the diagnostics.
  const unseenWhyRef = useRef('');
  const lookAtNewest = useCallback((): 'seen' | 'covered' | 'unseen' => {
    const unseen = (why: string) => {
      unseenWhyRef.current = why;
      return 'unseen' as const;
    };
    const scroll = scrollRef.current;
    const content = contentRef.current;
    const all = allRowsRef.current;
    if (!scroll || !content || all.length === 0) return unseen('empty');
    // On its way to a message further back, the end of a thread is only passed.
    if (seeksRef.current()) return unseen('searching');
    if (rangeRef.current.end !== all.length) return unseen('scrolled');
    if (place.aboveEnd() >= BOTTOM_SLACK) {
      return unseen('scrolled');
    }
    // The newest row that shows anything: a row can render nothing (a call
    // membership refresh with hidden events shown, a change of pins that
    // changes nothing), and is then seen with the row before it.
    let element: HTMLElement | null = null;
    for (let index = all.length - 1; !element && index >= rangeRef.current.start; index -= 1) {
      const id = CSS.escape(all[index].item.id);
      element = content.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
      // Not rendered yet: what it shows is still to come.
      if (!element && !content.querySelector(`[data-empty-row="${id}"]`)) {
        return unseen('not-rendered');
      }
    }
    if (!element) return unseen('not-rendered');
    const view = scroll.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (!rowEndInView(box, view.top, view.bottom)) return unseen('out-of-view');
    if (scroll.hasAttribute('data-timeline-loading')) return 'covered';
    const shown = coverProbes(box, view).some(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return !!hit && (scroll.contains(hit) || !!hit.closest('[data-timeline-float]'));
    });
    if (!shown) return 'covered';
    if (!document.hasFocus() || document.visibilityState !== 'visible') return unseen('no-focus');
    // A window left in focus with nobody at it reads nothing: the user's
    // other devices go on telling of what comes.
    if (!userAtWindow()) return unseen('away');
    return 'seen';
  }, [place, allRowsRef, contentRef, rangeRef, scrollRef]);
  newestSeenRef.current = () => lookAtNewest() === 'seen';

  // Whether this view of the room is still up.
  const viewUpRef = useRef(true);

  // For the diagnostics: what the newest row is, and the room's count.
  const unreadRef = useRef(room.unread);
  unreadRef.current = room.unread;
  const newestKind = useCallback(() => {
    const all = itemsRef.current;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const entry = all[index];
      if (entry.kind === 'event' && entry.eventId) return entry.body.t;
    }
    return undefined;
  }, [itemsRef]);
  // An unread room whose newest message is not read is noted once for each
  // message and reason.
  const heldNoteRef = useRef<string>(undefined);
  const noteHeld = useCallback(
    (why: string) => {
      const newest = latestEventIdRef.current;
      if (!hasUnreadRef.current || markedRef.current === newest) return;
      const note = `${newest} ${why}`;
      if (heldNoteRef.current === note) return;
      heldNoteRef.current = note;
      diagnostics.readHeld(params.roomId, why, newestKind());
    },
    [params, newestKind]
  );

  // Reads up to a message that was seen. It counts as read, and the offer
  // goes, only once the read went through.
  const sendReadRef = useRef<(read: TimedRead) => Promise<unknown> | undefined>(undefined);
  sendReadRef.current = (read) => {
    // A retry or queued read can outlive the snapshot that scheduled it.
    if (markerPendingRef.current) return undefined;
    const answer = command(
      'timeline.markRead',
      withRead({ ...params, private: hideActivity }, read)
    );
    diagnostics.read('seen', params.roomId, newestKind(), () => unreadRef.current, answer);
    return answer;
  };
  const readDoneRef = useRef<(read: SeenRead, last: boolean) => void>(undefined);
  readDoneRef.current = (read, last) => {
    markedRef.current = read.eventId;
    // eslint-disable-next-line no-param-reassign
    if (!inThread && read.eventId === latestEventIdRef.current) visit.readSinceDivider = true;
    if (read.offered && unreadTargetRef.current) setUnreadTarget(undefined);
    // A newer message came while this read was on its way.
    if (last && viewUpRef.current && latestEventIdRef.current !== read.eventId) {
      markReadCheckRef.current();
    }
  };
  const [seenReads] = useState(
    () =>
      new SeenReads(
        (read) => sendReadRef.current?.(read),
        (read, last) => readDoneRef.current?.(read, last)
      )
  );
  useLayoutEffect(() => {
    viewUpRef.current = true;
    seenReads.setOpen(true);
    return () => {
      viewUpRef.current = false;
      seenReads.setOpen(false);
    };
  }, [seenReads]);
  const ownReadsRef = useRef<OwnReads>(undefined);
  ownReadsRef.current ??= new OwnReads((own, at) =>
    seenReads.see({ eventId: own, offered: false }, at)
  );
  // Leaving the room, or the app, the user's own messages are read too.
  useEffect(() => {
    const ownReads = ownReadsRef.current;
    const onLeave = () => ownReads?.flush();
    const onHidden = () => {
      if (document.visibilityState === 'hidden') onLeave();
    };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onLeave);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onLeave);
      onLeave();
    };
  }, []);

  // The room is read, without the user asking, only when its newest message
  // is seen (`lookAtNewest`), and still is a frame later: it was painted.
  const markSeen = useCallback(() => {
    if (!latestEventId) return;
    // Its newest message seen, the room is read, also with Jump to Unread
    // offered (it opened at the bottom before its read marker was known, or
    // the marker is further back than what is loaded): the offer goes with
    // the read, as in v1.9.3.
    const offered = !inThread && !!unreadTargetRef.current;
    if (inThread) {
      // A thread is read as soon as it shows, and again with every reply
      // that comes while it is followed: its own receipt, whatever the
      // room's count says. The backend picks the reply the receipt is for:
      // the newest up to the one seen that is not the root or removed.
      if (markedRef.current === latestEventId) return;
    } else {
      if (markerPendingRef.current) {
        noteHeld('opening');
        return;
      }
      if (!countedRef.current) {
        noteHeld('count');
        return;
      }
      if (focus.t === 'live' && hasUnreadRef.current && !unreadLookedRef.current) {
        noteHeld('opening');
        return;
      }
      // The room's count can say read while its read marker, which places
      // the "New Messages" line and where the room opens, is still behind:
      // another client sent only a receipt, or the user's own message came
      // last. Seen to the end, the marker comes along.
      // From what the page knows, not only from a marker row: the room's
      // read marker is not on its newest event (or there is none), also when
      // the marker's event is further back than what is loaded, or one the
      // timeline does not show.
      const behind = markerBehindRef.current || fullyReadEventIdRef.current !== latestEventId;
      // Once in each visit the room is read even when nothing says it is
      // behind (as v1.9.3 read it at the bottom): its read marker can be on
      // an event this device does not hold, which the page cannot compare.
      // The backend writes nothing when neither the receipt nor the marker
      // would move.
      if (markedRef.current === latestEventId && !hasUnreadRef.current && !behind) return;
    }
    if (
      !inThread &&
      !offered &&
      !hasUnreadRef.current &&
      document.hasFocus() &&
      onlyOwnSince(
        itemsRef.current,
        (id) => id === markedRef.current || id === fullyReadEventIdRef.current
      )
    ) {
      ownReadsRef.current?.wait(latestEventId);
      return;
    }
    // The event seen is named: the backend reads up to it, not up to
    // whatever came in since.
    ownReadsRef.current?.covered();
    seenReads.see({ eventId: latestEventId, offered });
  }, [inThread, focus, latestEventId, noteHeld, seenReads, itemsRef, markerPendingRef]);

  // While something stays over the timeline, it is looked at again less and
  // less often (up to every few seconds), and at once when a dialog, menu or
  // viewer above it closes.
  const lookFrameRef = useRef<number>(undefined);
  const coveredRef = useRef<{ timer?: number; delay: number }>({ delay: COVERED_LOOK_MS });
  const tryMarkAsRead = useCallback(() => {
    if (lookFrameRef.current !== undefined) cancelAnimationFrame(lookFrameRef.current);
    lookFrameRef.current = undefined;
    const covered = coveredRef.current;
    window.clearTimeout(covered.timer);
    covered.timer = undefined;
    if (!paintedRef.current || !live || !latestEventId) return;
    const lookAgainIfCovered = (look: 'seen' | 'covered' | 'unseen') => {
      if (look !== 'seen') noteHeld(look === 'covered' ? look : unseenWhyRef.current);
      if (look !== 'covered') {
        covered.delay = COVERED_LOOK_MS;
        return;
      }
      const waiting = inThread
        ? markedRef.current !== latestEventIdRef.current
        : hasUnreadRef.current || markerBehindRef.current;
      if (!waiting) return;
      covered.timer = window.setTimeout(() => markReadCheckRef.current(), covered.delay);
      covered.delay = Math.min(covered.delay * 2, COVERED_LOOK_MAX_MS);
    };
    const newest = latestEventId;
    lookFrameRef.current = requestAnimationFrame(() => {
      const first = lookAtNewest();
      if (first !== 'seen') {
        lookFrameRef.current = undefined;
        lookAgainIfCovered(first);
        return;
      }
      lookFrameRef.current = requestAnimationFrame(() => {
        lookFrameRef.current = undefined;
        if (!paintedRef.current) return;
        const second = lookAtNewest();
        lookAgainIfCovered(second);
        if (second !== 'seen') return;
        // A newer row came between the looks: look at that one.
        if (latestEventIdRef.current !== newest) markReadCheckRef.current();
        else markSeen();
      });
    });
  }, [
    live,
    inThread,
    latestEventId,
    lookAtNewest,
    markSeen,
    noteHeld,
    paintedRef,
    markReadCheckRef,
  ]);
  useLayoutEffect(() => {
    const covered = coveredRef.current;
    const portal = document.getElementById('portalContainer');
    const observer = new MutationObserver(() => {
      if (covered.timer !== undefined) markReadCheckRef.current();
    });
    if (portal) observer.observe(portal, { childList: true });
    const stopCover = onPageCover(() => {
      if (covered.timer !== undefined) markReadCheckRef.current();
    });
    return () => {
      observer.disconnect();
      stopCover();
      if (lookFrameRef.current !== undefined) cancelAnimationFrame(lookFrameRef.current);
      lookFrameRef.current = undefined;
      window.clearTimeout(covered.timer);
    };
  }, [markReadCheckRef]);
  markReadCheckRef.current = tryMarkAsRead;
  useEffect(() => onUserReturn(() => markReadCheckRef.current()), [markReadCheckRef]);

  // When the room came on screen.
  const openedAtRef = useRef<number>(undefined);
  useEffect(() => {
    if (!painted || status !== 'ready') return undefined;
    // Give the view a moment: opening a room and leaving at once reads
    // nothing. From then on what comes in view is read at once, so that the
    // user's other devices do not tell of it. A thread is read at once.
    openedAtRef.current ??= performance.now();
    const left = inThread ? 0 : openedAtRef.current + OPENING_READ_MS - performance.now();
    const timer = window.setTimeout(tryMarkAsRead, Math.max(0, left));
    // Looked at again once the view has settled, if that came too early.
    const again = window.setTimeout(() => {
      if (markedRef.current !== latestEventIdRef.current) tryMarkAsRead();
    }, Math.max(0, left) + OPENING_READ_MS);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(again);
    };
  }, [
    painted,
    status,
    inThread,
    tryMarkAsRead,
    following,
    // What is mounted changed: the newest row may have come into view.
    rows,
    hasUnread,
    counted,
    unreadTarget,
    unreadLooked,
    // Placement can settle on the same ID as the provisional receipt.
    markerPending,
    fullyReadEventId,
  ]);

  // The offer goes once the room is read: refused, the room stays unread and
  // the offer stays, to be pressed again.
  // The line goes once the room is read, as in v1.9.3, but never from under
  // the user's eyes: once it has been on screen in a window in use and the
  // user has gone past it (it is above the view), or at once when they mark
  // the room as read (Mark as Read, Escape).
  const dismissDivider = useCallback(
    (acted?: { line: DividerBoundary | null | undefined; offer?: string }) => {
      // The Jump to Unread offer there was when the user asked goes too.
      if (acted?.offer && unreadTargetRef.current === acted.offer) dismissUnreadTarget();
      if (!mainTimeline || visit.divider === null) return;
      if (acted && !sameDivider(visit.divider, acted.line)) return;
      // eslint-disable-next-line no-param-reassign
      visit.divider = null;
      // eslint-disable-next-line no-param-reassign
      visit.readSinceDivider = true;
      setVisitDivider(null);
    },
    [mainTimeline, visit, dismissUnreadTarget, setVisitDivider]
  );
  // The offer on screen, for a read the room view asks for (Escape).
  useLayoutEffect(() => {
    if (!mainTimeline) return undefined;
    // eslint-disable-next-line no-param-reassign
    visit.offer = unreadTarget;
    return () => {
      // eslint-disable-next-line no-param-reassign
      if (visit.offer === unreadTarget) visit.offer = undefined;
    };
  }, [mainTimeline, visit, unreadTarget]);
  useLayoutEffect(() => {
    // eslint-disable-next-line no-param-reassign
    visit.dismiss = dismissDivider;
    return () => {
      // eslint-disable-next-line no-param-reassign
      if (visit.dismiss === dismissDivider) visit.dismiss = undefined;
    };
  }, [visit, dismissDivider]);
  // A read from anywhere (another device too) lets messages that come while
  // the user is away place a line of their own, and clears any stale offer.
  const wasUnreadRef = useRef(hasUnread);
  useEffect(() => {
    if (wasUnreadRef.current && !hasUnread && !provisional) {
      // eslint-disable-next-line no-param-reassign
      visit.readSinceDivider = true;
      if (unreadTargetRef.current) dismissUnreadTarget();
    }
    wasUnreadRef.current = hasUnread;
  }, [hasUnread, provisional, visit, dismissUnreadTarget]);
  const dividerSeenRef = useRef(false);
  useEffect(() => {
    dividerSeenRef.current = false;
  }, [visitDivider]);
  const checkDividerPassed = useCallback(() => {
    const scroll = scrollRef.current;
    if (!mainTimeline || !scroll || !visitDivider || visitDivider.beforeId === undefined) return;
    const line = contentRef.current?.querySelector<HTMLElement>('[data-new-divider]');
    if (line) {
      const view = scroll.getBoundingClientRect();
      const box = line.getBoundingClientRect();
      if (box.bottom > view.top && box.top < view.bottom) {
        if (document.hasFocus() && document.visibilityState === 'visible') {
          dividerSeenRef.current = true;
        }
        return;
      }
      // Below the view: the user has not come to it.
      if (box.top >= view.bottom) return;
    } else {
      // Not mounted: gone past when its row is above the rows mounted.
      const index = allRowsRef.current.findIndex((row) => row.newDivider);
      if (index < 0 || index >= rangeRef.current.start) return;
    }
    if (dividerSeenRef.current && !hasUnreadRef.current) dismissDivider();
  }, [mainTimeline, visitDivider, dismissDivider, scrollRef, contentRef, allRowsRef, rangeRef]);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !visitDivider?.beforeId) return undefined;
    let frame = requestAnimationFrame(checkDividerPassed);
    const onChange = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(checkDividerPassed);
    };
    scroll.addEventListener('scroll', onChange, { passive: true });
    window.addEventListener('focus', onChange);
    document.addEventListener('visibilitychange', onChange);
    return () => {
      cancelAnimationFrame(frame);
      scroll.removeEventListener('scroll', onChange);
      window.removeEventListener('focus', onChange);
      document.removeEventListener('visibilitychange', onChange);
    };
  }, [visitDivider, checkDividerPassed, rows, hasUnread, scrollRef]);

  const reportReadFailure = useContext(ReadFailuresContext);
  const handleMarkAsRead = () => {
    if (!paintedRef.current) return;
    const offer = unreadTargetRef.current;
    const acted = { line: visit.divider };
    const mark = () => {
      // Not asked again by itself (see `useMarkAsRead`).
      const answer = command('timeline.markRead', { ...params, private: hideActivity });
      diagnostics.read('asked', roomId, newestKind(), () => unreadRef.current, answer);
      answer
        .then(() => {
          reportReadFailure(roomSetKey([roomId]), undefined);
          dismissDivider(acted);
          if (unreadTargetRef.current === offer) dismissUnreadTarget();
        })
        .catch((error) => {
          console.error('[RoomTimeline] Failed to mark the room as read:', error);
          if (wasCancelled(error)) return;
          reportReadFailure(roomSetKey([roomId]), {
            message: markAsReadFailure(1, 1),
            retry: mark,
          });
        });
    };
    mark();
  };

  // Back at the window, one sees what came meanwhile. Away from it, nothing more
  // comes that the own messages could be read with.
  useDocumentFocusChange(
    useCallback(
      (isFocused: boolean) => {
        if (isFocused) tryMarkAsRead();
        else ownReadsRef.current?.flush();
      },
      [tryMarkAsRead]
    )
  );

  return { unreadTarget, dismissUnreadTarget, handleMarkAsRead };
};
