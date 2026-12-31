import { RefObject, useCallback } from 'react';
import { useMadeFor } from '../../../hooks/useMadeFor';
import { useMarkAsRead } from '../../../hooks/useMarkAsRead';
import { useSteady } from '../../../hooks/useSteady';
import type { RoomVisit } from '../timelineRows';
import { useEscapeReads } from './useEscapeReads';

/** How far the messages of a room have come. */
type Seen = {
  arePainted: boolean;
  /** An Escape came before they were: it reads what it could not have meant yet. */
  isAwaited: boolean;
};

type ReadingOptions = {
  /** Names the account and its room. */
  room: string;
  roomId: string;
  visit: RoomVisit;
  /** The view on the page, `inert` while its room is left. */
  viewRef: RefObject<HTMLElement | null>;
};

/** Has Escape read the room, and only what was seen of it. */
export const useReading = ({ room, roomId, visit, viewRef }: ReadingOptions) => {
  const markAsRead = useMarkAsRead();
  const [seen] = useMadeFor<Seen>(room, () => ({ arePainted: false, isAwaited: false }));

  const read = async () => {
    const acted = { line: visit.divider, offer: visit.offer };
    const failed = await markAsRead(roomId);
    if (failed.length === 0) visit.dismiss?.(acted);
  };

  useEscapeReads(() => {
    if (viewRef.current?.inert) return;
    if (seen.arePainted) read();
    else seen.isAwaited = true;
  });

  return {
    /** Whether the messages are on screen. */
    arePainted: useCallback(() => seen.arePainted, [seen]),
    onPainted: useSteady(() => {
      seen.arePainted = true;
      if (!seen.isAwaited) return;
      seen.isAwaited = false;
      if (!viewRef.current?.inert) read();
    }),
    onClosed: useSteady(() => {
      seen.arePainted = false;
    }),
  };
};
