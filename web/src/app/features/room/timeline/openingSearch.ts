import { useLayoutEffect, useState } from 'react';
import type { TimelineItem } from '../../../../backend/protocol.gen';

/** Whether one of these messages is looked for, and not here yet. */
export const isSought = (
  eventIds: readonly (string | undefined)[],
  items: ReadonlyArray<TimelineItem>
): boolean =>
  eventIds.some(
    (eventId) =>
      eventId !== undefined &&
      !items.some((item) => item.kind === 'event' && item.eventId === eventId)
  );

/**
 * Whether a thread that opened at a message has yet to find it, page by page.
 * Its newest replies are here then, and are not what was asked for: it shows as
 * loading. Once it has shown messages it never does again: those stay.
 */
export const useOpeningSearch = (
  inThread: boolean,
  eventId: string | undefined,
  items: ReadonlyArray<TimelineItem>
): boolean => {
  const [openedAt, setOpenedAt] = useState(inThread ? eventId : undefined);
  const searching = openedAt !== undefined && openedAt === eventId && isSought([openedAt], items);
  useLayoutEffect(() => {
    if (!searching) setOpenedAt(undefined);
  }, [searching]);
  return searching;
};
