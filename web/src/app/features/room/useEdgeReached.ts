import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EventItem, TimelineItem } from '../../../backend/protocol.gen';

/** How long the messages of an answer may come after it. */
const WAIT_MS = 1000;

/** The oldest event (`step` 1) or the newest (-1) that `suits`, whatever stands beyond it. */
const outermost = (
  items: ReadonlyArray<TimelineItem>,
  step: 1 | -1,
  suits: (event: EventItem) => boolean = () => true
): EventItem | undefined => {
  for (let index = step === 1 ? 0 : items.length - 1; items[index]; index += step) {
    const item = items[index];
    if (item.kind === 'event' && suits(item)) return item;
  }
  return undefined;
};

/** The ID of the oldest event (`step` 1) or the newest (-1), whatever stands before or after it. */
export const outermostEvent = (items: ReadonlyArray<TimelineItem>, step: 1 | -1) =>
  outermost(items, step)?.id;

/** The message that is the last on its side, by the name it has in every backend. */
export const lastOnSide = (items: ReadonlyArray<TimelineItem>, step: 1 | -1) =>
  outermost(items, step, ({ eventId }) => !!eventId)?.eventId;

/** Whether a list still goes as far as the message it was last known to end with. */
export const reachesStill = (
  items: ReadonlyArray<TimelineItem>,
  step: 1 | -1,
  last: string | undefined
): boolean => last === undefined || !!outermost(items, step, ({ eventId }) => eventId === last);

/**
 * Whether a timeline has all there is on one side of it: the older (`step` 1)
 * or the newer (-1), as told by the answer to a request for more (`answered`).
 *
 * The answer can come before its messages. What stands for them stays until
 * they are here (`joined`): without either the timeline would be shorter for a
 * moment, and the view move. They are here once another event is the outermost
 * one than when they were asked for, which none that comes in at the other
 * side changes. An answer that brings none is waited out.
 *
 * The answer holds for as long as the message is here that it ends with. A
 * backend that had to start anew gives the newest ones only: then there is
 * more to ask for again, to the last answer, also once that message is back:
 * with it comes what stands before the first message of a room.
 */
export const useEdgeReached = <P>(
  params: P,
  items: ReadonlyArray<TimelineItem>,
  step: 1 | -1,
  wait = WAIT_MS
) => {
  const [answer, setAnswer] = useState<{
    params: P;
    edge?: string;
    waited: boolean;
    /** The last message on this side, of those that are here. */
    last?: string;
  }>();
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const given = answer?.params === params ? answer : undefined;
  const last = given?.last;
  const holds = useMemo(() => reachesStill(items, step, last), [items, step, last]);
  const current = holds ? given : undefined;
  const holdsRef = useRef(holds);
  holdsRef.current = holds;
  // What asks for more can do so before the answer is rendered.
  const answeredRef = useRef<P>(undefined);

  useEffect(() => {
    if (!current || current.waited) return undefined;
    const timer = window.setTimeout(() => setAnswer({ ...current, waited: true }), wait);
    return () => window.clearTimeout(timer);
  }, [current, wait]);

  useEffect(() => {
    if (holds) return;
    answeredRef.current = undefined;
    setAnswer((now) => (now === given ? undefined : now));
  }, [holds, given]);

  const joined = !!current && (current.waited || current.edge !== outermostEvent(items, step));
  useEffect(() => {
    if (!current || !joined) return;
    const now = lastOnSide(items, step);
    if (now !== current.last) setAnswer({ ...current, last: now });
  }, [current, joined, items, step]);

  /** Before a request: what to call when its answer says that there is no more. */
  const ask = useCallback(() => {
    const edge = outermostEvent(itemsRef.current, step);
    const reached = lastOnSide(itemsRef.current, step);
    return () => {
      answeredRef.current = params;
      holdsRef.current = true;
      setAnswer({ params, edge, waited: false, last: reached });
    };
  }, [params, step]);
  /** Whether there is nothing to ask for any more, known at once. */
  const isAnswered = useCallback(
    () => answeredRef.current === params && holdsRef.current,
    [params]
  );

  return {
    answered: !!current,
    joined,
    ask,
    isAnswered,
  };
};
