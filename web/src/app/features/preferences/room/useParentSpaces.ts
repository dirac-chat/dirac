import { useMemo } from 'react';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { useStreamItems } from '../../../../backend/hooks';
import { StateEvent } from '../../../../types/matrix/room';
import { useRoomHere } from './room';

/**
 * The account's spaces that list the room: those the room itself names as
 * its own, if there are any, else all of them.
 */
export const useParentSpaces = (): RoomSummary[] => {
  const { room, who } = useRoomHere();
  const { roomId } = room;
  const rooms = useStreamItems('rooms', {}, who.account);
  const spaces = useStreamItems('spaces', {}, who.account);
  const parents = useStreamItems(
    'roomState',
    { roomId, type: StateEvent.SpaceParent },
    who.account
  );
  return useMemo(() => {
    const listing = new Set(
      spaces
        .filter(({ children }) => children.some((child) => child.roomId === roomId))
        .map((space) => space.roomId)
    );
    const named = new Set(
      parents
        .filter(({ content }) => Array.isArray((content as { via?: unknown } | null)?.via))
        .map(({ stateKey }) => stateKey)
    );
    const all = rooms.filter(
      (one) =>
        one.isSpace &&
        one.membership === 'joined' &&
        one.roomId !== roomId &&
        listing.has(one.roomId)
    );
    const own = all.filter((one) => named.has(one.roomId));
    return own.length > 0 ? own : all;
  }, [rooms, spaces, parents, roomId]);
};
