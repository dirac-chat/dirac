import { MouseEventHandler, useCallback, useEffect } from 'react';
import { onceStaying } from '../../../state/leftRoom';
import { timelineJump } from '../timelineJump';
import { EventItem, Focus, TimelineItem } from '../../../../backend/protocol.gen';
import { useStreamStatus } from '../../../../backend/hooks';
import { TimelinePages } from './useTimelinePages';
import { TimelineView } from './useViewPlace';

/** How long a thread's seek, at the thread's start, waits for the thread's
 * root before it shows the event in the room anyway. */
const SEEK_SETTLE_MS = 3000;

type Props = {
  focus: Focus;
  items: ReadonlyArray<TimelineItem>;
  status: ReturnType<typeof useStreamStatus>;
  inThread: boolean;
  atStart: boolean;
  eventId?: string;
  onJump: (eventId?: string) => void;
  findItem: (predicate: (item: EventItem) => boolean) => EventItem | undefined;
  viewPlace: TimelineView;
  pages: TimelinePages;
};

/** Goes to a message, also to one that is not loaded yet. */
export const useShowEvent = (props: Props) => {
  const { focus, items, status, inThread, atStart, eventId, onJump, findItem, viewPlace, pages } =
    props;
  const { linkedRow, manualSeek, routeJump, scrollRef, setManualSeek, setReveal } = viewPlace;
  const { isOlderAwaited, loadOlder, loadRetry, loadingBack } = pages;

  // A thread has no timeline around an event: an event it has not loaded is
  // looked for further back in it, page by page, as v1.9.3 loaded the
  // thread around it. One the thread does not hold is shown in the room.
  const manualSeekJump = manualSeek?.route === eventId ? manualSeek?.jump : undefined;
  const seekJump = manualSeekJump ?? (inThread && !linkedRow ? routeJump : undefined);
  const seekId = seekJump?.target();
  useEffect(() => {
    if (!seekId || seekJump?.target() !== seekId || status !== 'ready') return undefined;
    const target = findItem((item) => item.eventId === seekId);
    if (target) {
      setManualSeek(undefined);
      if (manualSeekJump) setReveal(manualSeek);
      return undefined;
    }
    if (atStart) {
      // A thread knows its start from what loading older events answered,
      // which can come before those events do. Its root comes with its
      // oldest replies, so once the root is there the thread does not hold
      // the event. Until then each event that arrives looks again, and the
      // jump waits a while in case the root never shows.
      const root = focus.t === 'thread' ? focus.rootId : undefined;
      const toRoom = () =>
        onceStaying(scrollRef.current, () => {
          setManualSeek(undefined);
          onJump(seekId);
        });
      if (!root || findItem((item) => item.eventId === root)) return toRoom();
      let forget: (() => void) | undefined;
      const timer = window.setTimeout(() => {
        if (seekJump.target() === seekId) forget = toRoom();
      }, SEEK_SETTLE_MS);
      return () => {
        window.clearTimeout(timer);
        forget?.();
      };
    }
    // Whoever waits for it is like one who scrolls there: one page ahead.
    if (!loadingBack && !isOlderAwaited(Infinity)) loadOlder(true);
    return undefined;
  }, [
    loadRetry,
    seekId,
    seekJump,
    status,
    items,
    atStart,
    loadingBack,
    focus,
    findItem,
    manualSeek,
    manualSeekJump,
    loadOlder,
    isOlderAwaited,
    onJump,
    setManualSeek,
    setReveal,
    scrollRef,
  ]);

  /** Shows an event: where it stands if it is loaded, around it otherwise. */
  const showEvent = useCallback(
    (targetId: string) => {
      const target = findItem((item) => item.eventId === targetId);
      const request = { route: eventId, jump: timelineJump(targetId) };
      if (!target) {
        // Not among the loaded events: further back in the thread, or the
        // timeline around it.
        if (inThread) setManualSeek(request);
        else onJump(targetId);
        return;
      }
      setReveal(request);
    },
    [eventId, findItem, inThread, onJump, setManualSeek, setReveal]
  );

  const handleOpenReply: MouseEventHandler = useCallback(
    (evt) => {
      const targetId = evt.currentTarget.getAttribute('data-event-id');
      if (targetId) showEvent(targetId);
    },
    [showEvent]
  );

  return { showEvent, handleOpenReply };
};
