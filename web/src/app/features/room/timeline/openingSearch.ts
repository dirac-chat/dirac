import { useCallback, useLayoutEffect, useState } from 'react';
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
 * loading. Once it has shown messages it never does again: those stay. Another
 * message that is asked for on the way (`seekInstead`) takes the place of the first.
 */
export const useOpeningSearch = (
  inThread: boolean,
  eventId: string | undefined,
  items: ReadonlyArray<TimelineItem>
): { searching: boolean; seekInstead: (soughtId: string) => void } => {
  const [opening, setOpening] = useState(
    inThread && eventId !== undefined ? { at: eventId, soughtId: eventId } : undefined
  );
  const searching =
    opening !== undefined && opening.at === eventId && isSought([opening.soughtId], items);
  useLayoutEffect(() => {
    if (!searching) setOpening(undefined);
  }, [searching]);
  const seekInstead = useCallback(
    (soughtId: string) => setOpening((last) => last && { ...last, soughtId }),
    []
  );
  return { searching, seekInstead };
};
