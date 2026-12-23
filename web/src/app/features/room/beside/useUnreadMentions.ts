import { useCallback, useEffect, useState } from 'react';
import { useCommand } from '../../../../backend/hooks';
import type { RoomSummary } from '../../../../backend/protocol.gen';

/** How many of the newest messages this device holds are looked through. */
const LOOKED_THROUGH = 1000;
const NONE: ReadonlySet<string> = new Set();

export type UnreadMentions = {
  /** The mentions not read yet when the room was opened, less those opened since. */
  unread: ReadonlySet<string>;
  seen: (eventId: string) => void;
};

/**
 * Opening a room reads it, so the mentions still unread in it are noted
 * before, for as long as it stays open. This device answers; nothing is
 * looked for in a room without any.
 */
export const useUnreadMentions = (room: RoomSummary): UnreadMentions => {
  const command = useCommand();
  const { roomId } = room;
  const [noted, setNoted] = useState<{ roomId: string; ids: ReadonlySet<string> }>();
  useEffect(() => {
    if (room.unread.mentions === 0) return undefined;
    let here = true;
    const look = async () => {
      const { found } = await command('room.mentionsLoaded', {
        roomId,
        names: true,
        limit: LOOKED_THROUGH,
      });
      if (!here || found.length === 0) return;
      const unread = await command('notifications.stillUnread', {
        messages: found.map(({ eventId, ts }) => ({ roomId, eventId, sent: ts })),
      });
      if (!here) return;
      const ids = found.filter((_, index) => unread[index]).map(({ eventId }) => eventId);
      setNoted({ roomId, ids: new Set(ids) });
    };
    // Without an answer there are no dots.
    look().catch(() => undefined);
    return () => {
      here = false;
      setNoted(undefined);
    };
    // The count as the room is opened, not as it is read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command, roomId]);
  const seen = useCallback(
    (eventId: string) =>
      setNoted((now) =>
        now?.ids.has(eventId)
          ? { ...now, ids: new Set([...now.ids].filter((id) => id !== eventId)) }
          : now
      ),
    []
  );
  return { unread: noted?.roomId === roomId ? noted.ids : NONE, seen };
};
