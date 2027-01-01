import { MouseEvent, RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { TimelineItem } from '../../../../backend/protocol.gen';
import type { useStreamStatus } from '../../../../backend/hooks';
import { useSteady } from '../../../hooks/useSteady';
import { onceStaying } from '../../../state/leftRoom';
import { timelineJump } from '../timelineJump';
import { eventIn } from './eventIn';
import { nextInSearch } from './threadSearch';
import type { TimelinePages } from './useTimelinePages';
import type { TimelineView } from './useViewPlace';

type GoToMessageOptions = {
  items: ReadonlyArray<TimelineItem>;
  itemsRef: RefObject<ReadonlyArray<TimelineItem>>;
  status: ReturnType<typeof useStreamStatus>;
  /** The message the address names. */
  eventId: string | undefined;
  /** The first message of the thread, where this is one. */
  rootId: string | undefined;
  /** There is nothing older than what is loaded, as was answered. */
  atStart: boolean;
  /** Opens the room at a message that is not here. */
  onJump: (eventId: string) => void;
  /** A thread that has shown nothing yet opens at this message, not at that of the address. */
  seekInstead: (eventId: string) => void;
  viewPlace: TimelineView;
  pages: TimelinePages;
};

/**
 * Goes to a message: where it stands, or else in the room around it. A thread
 * has no timeline around a message: there older replies are loaded until it
 * comes, for a message that was asked for here as for the one of the address.
 */
export const useGoToMessage = (options: GoToMessageOptions) => {
  const { items, itemsRef, status, eventId, rootId, atStart, onJump, seekInstead } = options;
  const { viewPlace, pages } = options;
  const { scrollRef, placedLinkRef, routeJump, manualSeek } = viewPlace;
  const { setReveal, setManualSeek } = viewPlace;
  const { isOlderAwaited, loadOlder, loadRetry, loadingBack } = pages;

  const goTo = useSteady((id: string) => {
    // What was looked for before is not wanted any more.
    manualSeek?.jump.cancel();
    setManualSeek(undefined);
    if (rootId !== undefined && placedLinkRef.current !== routeJump.target()) routeJump.cancel();
    seekInstead(id);
    const asked = { route: eventId, jump: timelineJump(id) };
    if (eventIn(itemsRef.current, id)) setReveal(asked);
    else if (rootId !== undefined) setManualSeek(asked);
    else onJump(id);
  });
  const onPress = useCallback(
    (evt: MouseEvent) => {
      const id = evt.currentTarget.getAttribute('data-event-id');
      if (id) goTo(id);
    },
    [goTo]
  );

  /** When the thread is left for the message, unless another one comes first. */
  const leaveRef = useRef<{ messages: number; jump: typeof routeJump; at: number }>(undefined);
  const asked = manualSeek?.route === eventId ? manualSeek : undefined;
  const isFound = status === 'ready' && !!eventIn(items, asked?.jump.target());
  // Before the page is seen: a thread that opens at it shows nothing else first.
  useLayoutEffect(() => {
    if (!isFound) return;
    setManualSeek(undefined);
    setReveal(asked);
  }, [isFound, asked, setManualSeek, setReveal]);

  useEffect(() => {
    if (rootId === undefined || status !== 'ready') return undefined;
    const jump = asked?.jump ?? routeJump;
    const targetId = jump.target();
    if (targetId === undefined || (!asked && placedLinkRef.current === targetId)) return undefined;

    const isLoading = loadingBack || isOlderAwaited(Infinity);
    const next = nextInSearch({ items, targetId, rootId, atStart, isLoading });
    if (next === 'loadOlder') loadOlder(true);
    if (typeof next === 'string') return undefined;

    const messages = items.filter(({ kind }) => kind === 'event').length;
    const since = leaveRef.current;
    const isSame = since?.messages === messages && since.jump === jump;
    const at = isSame ? since.at : performance.now() + next.leaveIn;
    leaveRef.current = { messages, jump, at };
    let forget: (() => void) | undefined;
    const leave = () => {
      forget = onceStaying(scrollRef.current, () => {
        if (jump.target() !== targetId) return;
        jump.cancel();
        onJump(targetId);
      });
    };
    const timer = window.setTimeout(leave, Math.max(0, at - performance.now()));
    return () => {
      window.clearTimeout(timer);
      forget?.();
    };
  }, [
    rootId,
    status,
    asked,
    routeJump,
    placedLinkRef,
    items,
    atStart,
    loadingBack,
    isOlderAwaited,
    loadOlder,
    // A refusal was waited out, or a page that brought nothing.
    loadRetry,
    scrollRef,
    onJump,
  ]);

  return { goTo, onPress };
};
