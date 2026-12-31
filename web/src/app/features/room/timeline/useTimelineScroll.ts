import { RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { TimelineItem } from '../../../../backend/protocol.gen';
import { TimelineRow } from '../timelineRows';
import { TimelineLiveHandoff } from './handoff';
import { BOTTOM_SLACK, SCROLL_INPUT_MS, TURN_BEGINS } from './shared';
import { TimelineWindow } from './useRowWindow';
import { TimelinePages } from './useTimelinePages';
import { TimelineView } from './useViewPlace';

/** How long the place of the newest message is good for the live timeline that takes over. */
const HANDED_PLACE_MS = 10_000;
/** How long after the rows got shorter Firefox can move the view by that again. */
const TAKEN_UP_MS = 200;

type Props = {
  allRows: TimelineRow[];
  live: boolean;
  focusedEventId?: string;
  editId?: string;
  onJump: (eventId?: string, follow?: TimelineLiveHandoff) => void;
  itemsRef: RefObject<ReadonlyArray<TimelineItem>>;
  win: TimelineWindow;
  viewPlace: TimelineView;
  pages: TimelinePages;
};

/** What follows from a scroll: whether the view goes on with the room, and where it is now. */
export const useTimelineScroll = (props: Props) => {
  const { allRows, live, focusedEventId, editId, onJump, itemsRef, win, viewPlace, pages } = props;
  const { allRowsRef, followingRef, rangeRef } = win;
  const { anchorRef, contentRef, eventAnchorRef, highlight, notePinned, pinToBottom, pinnedRef } =
    viewPlace;
  const { place, positionedRef, recordAnchor, restorePosition, scheduleMarkRead } = viewPlace;
  const { awaitTurn } = viewPlace;
  const { scrollInputAtRef, scrollRef, setFollowingState, shorterRef, wheeledDownRef } = viewPlace;
  const { atEnd, checkLoadOlder } = pages;

  // The newest row, and the one that was it before what came last. Of several
  // that come one after the other, the one before them all.
  const newestRowRef = useRef<{ id?: string; before?: string; at: number }>({ at: -Infinity });
  useLayoutEffect(() => {
    const id = allRows[allRows.length - 1]?.item.id;
    const newest = newestRowRef.current;
    if (id === newest.id) return;
    const at = performance.now();
    const before = at - newest.at <= SCROLL_INPUT_MS ? newest.before ?? newest.id : newest.id;
    newestRowRef.current = { id, before, at };
  }, [allRows]);

  /**
   * Whether a wheel turned down brought the view to the end as it was then: a
   * browser that scrolls smoothly goes there, and stops, though a message came
   * below it on the way.
   */
  const atFormerEnd = useCallback(
    (scroll: HTMLElement) => {
      const { id, before, at } = newestRowRef.current;
      if (!id || !before || place.fromBottom || !wheeledDownRef.current) return false;
      if (scrollInputAtRef.current > at) return false;
      if (performance.now() - scrollInputAtRef.current > SCROLL_INPUT_MS) return false;
      if (rangeRef.current.end !== allRowsRef.current.length) return false;
      const bottomOf = (rowId: string) =>
        scroll.querySelector(`[data-item-id="${CSS.escape(rowId)}"]`)?.getBoundingClientRect()
          .bottom;
      const now = bottomOf(id);
      const then = bottomOf(before);
      if (now === undefined || then === undefined) return false;
      return Math.abs(place.aboveEnd() - (now - then)) <= 2;
    },
    [place, allRowsRef, rangeRef, scrollInputAtRef, wheeledDownRef]
  );

  const atMountedEnd = useCallback(
    (scroll: HTMLElement, slack: number) =>
      atEnd &&
      scroll.clientHeight > 0 &&
      rangeRef.current.end === allRowsRef.current.length &&
      !place.late &&
      !(live && place.roomBelow > 0) &&
      place.aboveEnd() < slack,
    [atEnd, live, place, allRowsRef, rangeRef]
  );

  const newestPlace = useCallback(
    (scroll: HTMLElement): TimelineLiveHandoff['newest'] => {
      const item = allRowsRef.current[allRowsRef.current.length - 1]?.item;
      if (!item?.eventId) return undefined;
      const row = contentRef.current?.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
      if (!row) return undefined;
      return {
        eventId: item.eventId,
        bottom: row.getBoundingClientRect().bottom - scroll.getBoundingClientRect().top,
        until: performance.now() + HANDED_PLACE_MS,
      };
    },
    [allRowsRef, contentRef]
  );
  // The live timeline takes the place of this one, so a message being
  // edited here would close with what was typed: it joins once the edit ends.
  const joinLiveAtEnd = useCallback(
    (scroll: HTMLElement) => {
      if (live || editId || !atMountedEnd(scroll, 2)) return false;
      // A link to a reply in a thread shows the reply where it was sent; the
      // live timeline keeps thread replies in their thread, so it would take
      // the reply away while it is on screen.
      const linked = itemsRef.current.find(
        (item) => item.kind === 'event' && item.eventId === focusedEventId
      );
      if (linked?.kind === 'event' && linked.threadRoot) {
        const row = contentRef.current?.querySelector(`[data-item-id="${CSS.escape(linked.id)}"]`);
        const box = row?.getBoundingClientRect();
        const view = scroll.getBoundingClientRect();
        if (box && box.bottom > view.top && box.top < view.bottom) return false;
      }
      const highlighted = itemsRef.current.find(
        (item) => item.id === highlight?.id && item.kind === 'event'
      );
      onJump(undefined, {
        highlight:
          highlight && highlighted?.kind === 'event' && highlighted.eventId
            ? { eventId: highlighted.eventId, until: highlight.until }
            : undefined,
        newest: eventAnchorRef.current && place.roomBelow > 0 ? newestPlace(scroll) : undefined,
      });
      return true;
    },
    [
      live,
      editId,
      atMountedEnd,
      onJump,
      highlight,
      focusedEventId,
      newestPlace,
      place,
      itemsRef,
      eventAnchorRef,
      contentRef,
    ]
  );
  const editingRef = useRef(!!editId);
  useEffect(() => {
    const ended = editingRef.current && !editId;
    editingRef.current = !!editId;
    const scroll = scrollRef.current;
    if (ended && scroll && positionedRef.current) joinLiveAtEnd(scroll);
  }, [editId, joinLiveAtEnd, positionedRef, scrollRef]);

  const handleScroll = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll || !positionedRef.current || place.late) return;
    // Rows that got shorter end before where the view was, and the browser itself
    // moved it to that end. WebKit tells this before the new size, with which the
    // held message goes back to its place (`restoreAfterResize`), if it is still there.
    const held = eventAnchorRef.current;
    const end = scroll.scrollHeight - scroll.clientHeight;
    const cutShort =
      !!held &&
      Math.abs(held.scrollTop) > end + 1 &&
      Math.abs(scroll.scrollTop) >= end - 1 &&
      performance.now() - scrollInputAtRef.current > SCROLL_INPUT_MS &&
      !!scroll.querySelector(`[data-item-id="${CSS.escape(held.id)}"]`);
    if (cutShort) return;
    // The page put the view here itself, or the browser cut it off at the end of
    // rows that got shorter. The rows can be laid out for yet another size by now,
    // which is told only after this (`restoreAfterResize`): the view goes back to
    // its place before a new one is noted, or that would be lost. Not once anything
    // has scrolled: the user, or an edit that is brought into view as it opens.
    const noted = anchorRef.current?.scrollTop;
    const notScrolled =
      noted !== undefined &&
      (Math.abs(scroll.scrollTop - noted) < 1 ||
        (Math.abs(noted) > end + 1 && Math.abs(scroll.scrollTop) >= end - 1));
    if (notScrolled && !held && !followingRef.current) restorePosition(true);
    place.trimRoom();
    if (joinLiveAtEnd(scroll)) return;
    if (eventAnchorRef.current?.scrollTop === scroll.scrollTop) {
      checkLoadOlder();
      return;
    }
    eventAnchorRef.current = undefined;
    if (live) {
      const pinned = pinnedRef.current;
      // Moved up from the bottom by the user, if only a little (to read a
      // line the bottom cuts off): the view stops following, and follows
      // again only once scrolled back to the very bottom.
      const isUp =
        performance.now() - scrollInputAtRef.current <= SCROLL_INPUT_MS &&
        !!pinned &&
        scroll.scrollTop < pinned.top - 1;
      // Not by the user: as the wheel is turned down while the rows get
      // shorter, Firefox moves the view up by that once more.
      const shorter = shorterRef.current;
      const takenUp =
        isUp &&
        !place.fromBottom &&
        !!shorter &&
        wheeledDownRef.current &&
        followingRef.current &&
        performance.now() - shorter.at <= TAKEN_UP_MS &&
        Math.abs(pinned.top - scroll.scrollTop - shorter.by) <= 1 &&
        rangeRef.current.end === allRowsRef.current.length &&
        !atMountedEnd(scroll, 2);
      if (takenUp) shorterRef.current = undefined;
      const movedUp = isUp && !takenUp;
      // The bottom of the mounted rows is the newest message only when the
      // window reaches the newest loaded row.
      const atBottom =
        atMountedEnd(scroll, 2) ||
        (followingRef.current && !movedUp && atMountedEnd(scroll, BOTTOM_SLACK));
      // Off the bottom only because rows below grew (a preview, a decrypted
      // message) or the view changed its height (a phone's keyboard) since
      // the view was last at the bottom, before this scroll's event came. The
      // view stays at the bottom; it leaves it only when the user scrolls or
      // a jump moves it up.
      const scrolled = performance.now() - scrollInputAtRef.current <= SCROLL_INPUT_MS;
      const keptPlace = !!pinned && scroll.scrollTop >= pinned.top;
      const resized = !!pinned && scroll.clientHeight !== pinned.view;
      const grew = !!pinned && scroll.scrollHeight > pinned.height;
      const pushedOff =
        !atBottom &&
        followingRef.current &&
        rangeRef.current.end === allRowsRef.current.length &&
        (scrolled ? keptPlace && resized : resized || (keptPlace && grew));
      // A turn of the wheel up can begin with a pixel. Whether it goes on shows later.
      // On a busy computer it can be told so late that its time is over, and rows have
      // joined below meanwhile: the room is still followed then.
      const begins =
        followingRef.current &&
        (scrolled || !atBottom) &&
        !place.fromBottom &&
        !wheeledDownRef.current &&
        !!pinned &&
        !resized &&
        scroll.scrollHeight >= pinned.height &&
        scroll.scrollTop < pinned.top &&
        scroll.scrollTop > pinned.top - TURN_BEGINS;
      if (begins) {
        awaitTurn();
      } else if (pushedOff || takenUp) {
        pinToBottom(scroll);
      } else if (!atBottom && !followingRef.current && atFormerEnd(scroll)) {
        setFollowingState(true);
        pinToBottom(scroll);
      } else if (atBottom !== followingRef.current) {
        setFollowingState(atBottom);
        // The height noted before is from when the view last followed.
        pinnedRef.current = undefined;
      }
      if (atBottom && !begins) notePinned(scroll);
    }
    recordAnchor();
    checkLoadOlder();
    scheduleMarkRead();
  }, [
    restorePosition,
    live,
    joinLiveAtEnd,
    atFormerEnd,
    atMountedEnd,
    recordAnchor,
    checkLoadOlder,
    setFollowingState,
    scheduleMarkRead,
    pinToBottom,
    notePinned,
    place,
    scrollRef,
    positionedRef,
    eventAnchorRef,
    scrollInputAtRef,
    anchorRef,
    awaitTurn,
    followingRef,
    pinnedRef,
    shorterRef,
    wheeledDownRef,
    rangeRef,
    allRowsRef,
  ]);

  return { atMountedEnd, joinLiveAtEnd, handleScroll };
};

export type TimelineScroll = ReturnType<typeof useTimelineScroll>;
